import { type ElectronUI, button, delay, dialogInput, grid, pane, row, runSwift, until, withDesktopFocus } from "./electron";
import { chmod, cp, mkdir, open, readFile, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { release } from "node:os";

export type Case = [string, (ui: ElectronUI) => Promise<void>];
const names = `[...document.querySelectorAll('[data-pane="left"] [role="row"]')].map(e=>e.querySelector('[role="gridcell"]').textContent.trim())`;
const selected = `document.querySelectorAll('[data-pane="left"] [aria-selected="true"]').length`;
const openLocalButton = `document.querySelector('[aria-label="Open New Local Pane"]')`;
const twoLocalShortcut = 'keystroke "k" using {command down, shift down}';

/** Focus a control and press Return, as a keyboard user would. */
async function pressEnterOn(ui: ElectronUI, expression: string): Promise<void> {
  await ui.read(`(()=>{const e=${expression};e.focus();return document.activeElement===e})()`);
  for (const type of ["keyDown", "keyUp"] as const)
    await ui.call("Input.dispatchKeyEvent", {
      type,
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      ...(type === "keyDown" ? { text: "\r", unmodifiedText: "\r" } : {}),
    });
}

async function rafSettle(ui: ElectronUI): Promise<void> {
  await ui.call("Runtime.evaluate", {
    expression: "new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))",
    awaitPromise: true,
  });
}

async function resizeAndSettle(ui: ElectronUI, width: number, height: number): Promise<void> {
  const targetWidth = await ui.read<number>(`Math.max(820, Math.min(${width}, window.screen.availWidth))`);
  const targetHeight = await ui.read<number>(`Math.max(480, Math.min(${height}, window.screen.availHeight))`);
  await ui.read(`(()=>{window.resizeTo(${targetWidth},${targetHeight});return true})()`);
  await ui.wait(`window.innerWidth===${targetWidth}`, `window resized to ${targetWidth}px`);
  await rafSettle(ui);
}

/** Warp the real pointer onto a control so a native pop-up menu anchors there. */
async function warpTo(ui: ElectronUI, expression: string): Promise<void> {
  const point = await ui.read<{ x: number; y: number }>(
    `(()=>{const r=(${expression}).getBoundingClientRect();return {x:window.screenX+r.x+r.width/2,y:window.screenY+r.y+r.height/2}})()`,
  );
  runSwift("test-server/ui/warp-pointer.swift", [String(point.x), String(point.y)], 60000);
}

/** Open a control's native menu (keyboard or right-click) and press one item, or only report its state. */
export async function chooseFromNativeMenu(
  ui: ElectronUI,
  expression: string,
  item: string,
  via: "keyboard" | "right-click" = "keyboard",
  mode: "press" | "inspect" = "press",
): Promise<string> {
  return withDesktopFocus(async () => {
    await ui.runNativeRaw("get name");
    await warpTo(ui, expression);
    if (via === "right-click") await ui.click(expression, 1, 0, "right");
    else await pressEnterOn(ui, expression);
    let lastError: unknown;
    for (let attempt = 0; attempt < 8; attempt++) {
      await delay(100);
      try {
        return runSwift(
          "test-server/ui/pane-menu.swift",
          [String(ui.child!.pid), item, ...(mode === "inspect" ? ["inspect"] : [])],
          30000,
        );
      } catch (error) {
        lastError = error;
      }
    }
    // Include the helper's report (the menus it saw) in the failure.
    const report = (lastError as { stdout?: string } | undefined)?.stdout?.trim();
    throw report ? new Error(`${String(lastError)}\n${report}`) : lastError;
  });
}

/** Selectors and steps for the Compare Folders dialog, shared with the integration suite. */
export const comparison = {
  dialog: "document.querySelector('[data-testid=comparison-dialog]')",
  /** The newest comparison copy's outcome in the Transfers panel. */
  outcome: "[...document.querySelectorAll('[data-testid=comparison-job-outcome]')].at(-1)",
  inDialog(sel: string): string {
    return `${this.dialog}?.querySelector(${JSON.stringify(sel)})`;
  },
  row(path: string): string {
    return `[...${this.dialog}.querySelectorAll('[data-testid=comparison-rows] [role=row]')].find(r=>r.querySelector('[title]')?.title===${JSON.stringify(path)})`;
  },
  checkbox(path: string): string {
    return `${this.row(path)}.querySelector('[role=checkbox]')`;
  },
};

/** Open Compare Folders from a pane's context menu and wait for the scan to finish. */
export async function openComparison(ui: ElectronUI, from: "left" | "right" = "left"): Promise<void> {
  await chooseFromNativeMenu(ui, grid(from), "Compare Folders…", "right-click");
  await ui.wait(`!!${comparison.dialog}`, "comparison dialog");
  await ui.wait(
    `(${comparison.inDialog("[data-testid=comparison-status]")})?.innerText.startsWith('Comparison complete')`,
    "comparison complete",
    60000,
  );
}

/** Copy Selected, confirm, and wait for the dialog to hand the copy to the Transfers panel. */
export async function copyComparison(ui: ElectronUI): Promise<void> {
  await ui.click(comparison.inDialog("[data-testid=comparison-execute]"));
  await ui.wait(`!!${comparison.inDialog("[data-testid=comparison-confirm]")}`, "confirmation");
  await ui.click(comparison.inDialog("[data-testid=comparison-confirm-copy]"));
  await ui.wait(`!${comparison.dialog}`, "dialog closes after confirming");
}

/** A row's action and whether it is selected, or null when the row is not listed. */
export async function comparisonRow(ui: ElectronUI, path: string): Promise<{ action: string; selected: boolean } | null> {
  return JSON.parse(
    await ui.read<string>(
      `(()=>{const r=${comparison.row(path)};return JSON.stringify(r?{action:r.getAttribute('data-action'),selected:r.getAttribute('aria-selected')==='true'}:null)})()`,
    ),
  ) as { action: string; selected: boolean } | null;
}

async function openSecondLocalPane(ui: ElectronUI): Promise<void> {
  if (await ui.read(`!!document.querySelector('[data-pane="right"] [role="grid"]')`)) return;
  await ui.nativeAsync(twoLocalShortcut);
  await ui.wait(`!!document.querySelector('[data-pane="right"] [role="grid"]')`, "second local pane");
  await ui.wait(`!${openLocalButton}`, "Open New Local Pane hides with two Local panes");
}

/** Wait for the shell pid a pane's terminal printed, and return it. */
async function shellPid(ui: ElectronUI, id: "left" | "right", marker: string): Promise<number> {
  const printed = new RegExp(`${marker}=(\\d+)`);
  const rows = `${pane(id)}.querySelector('.xterm-rows')?.innerText ?? ''`;
  await until(async () => printed.test(await ui.read<string>(`(()=>${rows})()`)), `${marker} printed`, 10000);
  const text = await ui.read<string>(`(()=>${rows})()`);
  const pid = Number(text.match(printed)?.[1]);
  assert.ok(Number.isInteger(pid) && pid > 0, "the shell pid was captured");
  return pid;
}

function processExists(pid: number): boolean {
  try {
    execFileSync("kill", ["-0", String(pid)], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Dispatch a key `ui.key` has no code mapping for (Space, Home, End, arrows). */
async function pressKey(ui: ElectronUI, key: string): Promise<void> {
  const codes: Record<string, [string, number]> = {
    " ": ["Space", 32],
    Home: ["Home", 36],
    End: ["End", 35],
    ArrowLeft: ["ArrowLeft", 37],
    ArrowRight: ["ArrowRight", 39],
    ArrowDown: ["ArrowDown", 40],
  };
  const [code, vk] = codes[key];
  for (const type of ["keyDown", "keyUp"] as const)
    await ui.call("Input.dispatchKeyEvent", {
      type,
      key,
      code,
      windowsVirtualKeyCode: vk,
      nativeVirtualKeyCode: vk,
      ...(type === "keyDown" && key === " " ? { text: " ", unmodifiedText: " " } : {}),
    });
}

const settingsRow = (label: string): string =>
  `[...document.querySelectorAll('aside[aria-label="Locations and connections"] button')].find(e=>e.innerText.trim()===${JSON.stringify(label)})`;

export function localCases(root: string): Case[] {
  const files = join(root, "files");
  return [
    [
      "navigation, correction, history, breadcrumbs, refresh",
      async (ui) => {
        await mkdir(join(files, "child"), { recursive: true });
        await writeFile(join(files, "file1.txt"), "one");
        await ui.go(files);
        await ui.key("g", 12);
        await ui.fill(dialogInput, join(files, "missing"));
        await ui.button("Go");
        await ui.wait("!!document.querySelector('[role=dialog] [role=alert]')");
        assert.equal(await ui.read<string>(`${dialogInput}.value`), join(files, "missing"));
        await ui.fill(dialogInput, join(files, "child"));
        await ui.button("Go");
        await ui.wait("!document.querySelector('[role=dialog]')");
        await ui.button("Back");
        await ui.wait(`!!(${row("file1.txt")})`);
        await ui.button("Forward");
        await ui.wait(`${grid()}.getAttribute('aria-rowcount')==='0'`);
        await ui.button("files", pane());
        await ui.wait(`!!(${row("file1.txt")})`);
        await writeFile(join(files, "refreshed.txt"), "new");
        await ui.button("Refresh");
        await ui.wait(`!!(${row("refreshed.txt")})`);
      },
    ],
    [
      "natural sorting, folders first, all columns both directions, selection",
      async (ui) => {
        const dir = join(root, "sort");
        await mkdir(dir);
        for (const [name, size, time] of [
          ["file1.txt", 1, 2000],
          ["file2.txt", 2, 1000],
          ["file10.txt", 10, 3000],
        ] as const) {
          await writeFile(join(dir, name), Buffer.alloc(size));
          await utimes(join(dir, name), time, time);
        }
        for (const [name, time] of [
          ["folderA", 1000],
          ["folderZ", 3000],
        ] as const) {
          await mkdir(join(dir, name));
          await utimes(join(dir, name), time, time);
        }
        await ui.go(dir);
        for (const [column, asc, desc] of [
          ["Name", ["file1.txt", "file2.txt", "file10.txt"], ["file10.txt", "file2.txt", "file1.txt"]],
          ["Size", ["file1.txt", "file2.txt", "file10.txt"], ["file10.txt", "file2.txt", "file1.txt"]],
          ["Date Modified", ["file2.txt", "file1.txt", "file10.txt"], ["file10.txt", "file1.txt", "file2.txt"]],
        ] as const) {
          for (const [direction, expected] of [
            ["ascending", ["folderA", "folderZ", ...asc]],
            ["descending", ["folderZ", "folderA", ...desc]],
          ] as const) {
            const header = `${pane()}.querySelector('[aria-label^="Sort by ${column}"]')`;
            for (
              let i = 0;
              i < 2 && !(await ui.read(`${header}.getAttribute('aria-label').includes('currently ${direction}')`));
              i++
            )
              await ui.click(header);
            await ui.wait(
              `JSON.stringify(${names})===${JSON.stringify(JSON.stringify(expected))}`,
              `${column} ${direction} ordering`,
            );
          }
        }
        await ui.click(`${pane()}.querySelector('[aria-label^="Sort by Name"]')`);
        // Rows move when the sort lands, so a click aimed before then would hit another file.
        const byName = ["folderA", "folderZ", "file1.txt", "file2.txt", "file10.txt"];
        await ui.wait(`JSON.stringify(${names})===${JSON.stringify(JSON.stringify(byName))}`, "Name ordering before selecting");
        // Selection updates after the click returns, so wait for each count as below.
        await ui.select("file1.txt");
        await ui.wait(`${selected}===1`);
        await ui.select("file10.txt", "left", 4);
        await ui.wait(`${selected}===2`);
        await ui.select("file1.txt");
        await ui.wait(`${selected}===1`);
        await ui.select("file10.txt", "left", 8);
        await ui.wait(`${selected}===3`);
        await ui.key("a", 4);
        await ui.wait(`${selected}===5`);
        await ui.key("Escape");
        await ui.wait(`${selected}===0`);
      },
    ],
    [
      "hidden files, new-folder focus, rename and collision safety, dialog isolation",
      async (ui) => {
        await ui.go(files);
        await writeFile(join(files, ".hidden"), "hidden");
        await ui.button("Refresh");
        assert.equal(await ui.read(`!!(${row(".hidden")})`), false);
        await ui.key(".", 12);
        await ui.wait(`!!(${row(".hidden")})`);
        await ui.key(".", 12);
        await ui.wait(`!(${row(".hidden")})`);
        await ui.button("New Folder");
        const input = `${pane()}.querySelector('input')`;
        await ui.wait(`!!(${input}) && document.activeElement===(${input})`, "new folder retains rename focus");
        const focusDeadline = Date.now() + 300;
        await until(
          async () => {
            assert.equal(await ui.read(`document.activeElement===(${input})`), true, "rename field lost focus");
            return Date.now() >= focusDeadline;
          },
          "rename focus remains stable",
          1500,
        );
        await ui.call("Input.insertText", { text: "named folder" });
        await ui.key("Enter");
        await until(async () => (await readdir(files)).includes("named folder"), "folder renamed on disk");
        await ui.select("file1.txt");
        await ui.key("Enter");
        await ui.fill(input, "renamed.txt");
        await ui.key("Enter");
        await ui.wait(`!!(${row("renamed.txt")})`);
        await ui.select("renamed.txt");
        await ui.key("Enter");
        await ui.fill(input, "refreshed.txt");
        await ui.key("Enter");
        await ui.wait("document.body.innerText.includes('already exists')");
        assert.equal(await readFile(join(files, "renamed.txt"), "utf8"), "one");
        assert.equal(await readFile(join(files, "refreshed.txt"), "utf8"), "new");
        const before = (await readdir(files)).sort();
        const jobs = await ui.read<number>("document.querySelectorAll('#transfer-panel-jobs > [role=listitem]').length");
        await ui.select("renamed.txt");
        await ui.key("g", 12);
        await ui.fill(dialogInput, "isolated input");
        await ui.key("a", 4, ["selectAll"]);
        await ui.key("Backspace", 4);
        await ui.key("F5");
        await ui.key("n", 12);
        assert.equal(await ui.read("!!document.querySelector('[role=dialog]')"), true);
        await ui.key("Escape");
        assert.deepEqual((await readdir(files)).sort(), before);
        assert.equal(await ui.read<number>("document.querySelectorAll('#transfer-panel-jobs > [role=listitem]').length"), jobs);
      },
    ],
    [
      "inspector empty, text, image and filenames in narrow panes",
      async (ui) => {
        await cp("src/renderer/src/assets/crane-icon.png", join(files, "preview.png"));
        await ui.go(files);
        await ui.key("Escape");
        await ui.key("i", 4);
        const info = "document.querySelector('[aria-label=" + '"Close inspector"' + "]').closest('aside')";
        await ui.wait(`(${info}).innerText.includes('No selection')`);
        await ui.select("renamed.txt");
        await ui.wait("document.querySelector('pre')?.innerText==='one'");
        await ui.select("preview.png");
        await ui.wait("document.querySelector('img[alt=\"preview.png\"]')?.naturalWidth>0");
        const initial = await ui.read<{ width: number; height: number }>(
          "({ width: window.outerWidth, height: window.outerHeight })",
        );
        await resizeAndSettle(ui, 820, 760);
        await ui.wait(`${pane()}.querySelector('[role=gridcell]').getBoundingClientRect().width>80`, "visible narrow filename");
        await ui.button("Close inspector");
        await resizeAndSettle(ui, initial.width, initial.height);
      },
    ],
    [
      "200 files: bounded rows, real wheel scrolling and keyboard selection",
      async (ui) => {
        const large = join(root, "large");
        await mkdir(large);
        await Promise.all(
          Array.from({ length: 200 }, (_, i) => writeFile(join(large, `entry-${String(i).padStart(5, "0")}.txt`), "")),
        );
        await ui.go(large);
        await ui.wait(`${grid()}.getAttribute('aria-rowcount')==='200'`);
        assert.ok((await ui.read<number>(`${pane()}.querySelectorAll('[role=row]').length`)) < 100);
        const rect = await ui.read<{ x: number; y: number }>(
          `(()=>{const r=${grid()}.getBoundingClientRect();return {x:r.x+30,y:r.y+30}})()`,
        );
        for (let i = 0; i < 4; i++)
          await ui.call("Input.dispatchMouseEvent", { type: "mouseWheel", ...rect, deltaX: 0, deltaY: 2000 });
        await ui.wait(`!!(${row("entry-00199.txt")})`);
        await ui.select("entry-00199.txt");
        await ui.key("ArrowUp");
        await ui.wait(`(${row("entry-00198.txt")})?.getAttribute('aria-selected')==='true'`);
        assert.ok((await ui.read<number>(`${pane()}.querySelectorAll('[role=row]').length`)) < 100);
      },
    ],
    [
      "window chrome: empty favorites and breadcrumb refit after editing",
      async (ui) => {
        await ui.wait("document.body.innerText.includes('No favorites yet')", "empty favorites row");
        const geometry = JSON.parse(
          await ui.read<string>(
            `(()=>{const a=document.querySelector('aside[aria-label="Locations and connections"]');const p=document.querySelector('[data-pane="left"]');return JSON.stringify({aside:a.getBoundingClientRect().width,pane:p.getBoundingClientRect().x})})()`,
          ),
        ) as { aside: number; pane: number };
        assert.equal(Math.round(geometry.aside), 240, "sidebar is 240px wide");
        assert.equal(Math.round(geometry.pane), 256, "workspace starts at 256px");
        const empty = JSON.parse(
          await ui.read<string>(
            `(()=>{const b=[...document.querySelectorAll('aside button')].find((e)=>e.innerText.trim()==='Add…');return JSON.stringify({h:b.parentElement.getBoundingClientRect().height,connect:getComputedStyle(document.querySelector('aside button')).borderRadius})})()`,
          ),
        ) as { h: number; connect: string };
        assert.equal(Math.round(empty.h), 28);
        assert.equal(empty.connect, "8px");

        await ui.read(
          `(()=>{const b=[...document.querySelectorAll('aside button')].find((e)=>e.innerText.trim()==='Add…');b.focus();return document.activeElement===b})()`,
        );
        await ui.call("Input.dispatchKeyEvent", {
          type: "keyDown",
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
          text: "\r",
          unmodifiedText: "\r",
        });
        await ui.call("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
        });
        await ui.wait(
          "!!document.querySelector('[role=dialog]') && document.body.innerText.includes('Add Favorite')",
          "Add Favorite from empty row",
        );
        await ui.key("Escape");
        await ui.wait("!document.querySelector('[role=dialog]')", "Add Favorite closed");

        const segments = Array.from({ length: 24 }, (_, index) => `s${index}`);
        const parent = "parent-folder";
        const current = "current-folder";
        const deep = join(root, "crumb", ...segments, parent, current);
        await mkdir(deep, { recursive: true });
        await writeFile(join(deep, "file.txt"), "crumb");
        await resizeAndSettle(ui, 820, 600);
        assert.equal(await ui.read<number>("window.innerWidth"), 820, "window is 820px wide");
        await ui.go(deep);

        const header = JSON.parse(
          await ui.read<string>(
            `(()=>{const pane=${pane()};const header=pane.querySelector(':scope > div');const rect=header.getBoundingClientRect();const title=header.children[0].getBoundingClientRect();const pathRow=header.children[1].getBoundingClientRect();const border=parseFloat(getComputedStyle(header).borderBottomWidth);return JSON.stringify({header:rect.height,border,title:title.height,path:pathRow.height,top:title.top-rect.top,middle:pathRow.top-title.bottom,bottom:(rect.bottom-border)-pathRow.bottom})})()`,
          ),
        ) as { header: number; border: number; title: number; path: number; top: number; middle: number; bottom: number };
        assert.equal(Math.round(header.header), 60, "pane header is 60px including the hairline");
        assert.equal(Math.round(header.border * 2) / 2, 1, "pane header keeps a 1px hairline");
        assert.equal(Math.round(header.title), 22, "pane title row is 22px");
        assert.equal(Math.round(header.path), 22, "pane path row is 22px");
        assert.equal(Math.round(header.top), 6, "pane header has 6px above the title row");
        assert.equal(Math.round(header.middle), 3, "pane header has 3px between rows");
        assert.equal(Math.round(header.bottom), 6, "pane header has 6px below the path row");

        const crumbs = async (): Promise<{
          navW: number;
          navScroll: number;
          ringInNav: boolean;
          more: string | null;
          names: string[];
          labels: { text: string; sw: number; cw: number }[];
        }> =>
          JSON.parse(
            await ui.read<string>(
              `(()=>{const nav=document.querySelector('[data-pane="left"] nav[aria-label=Path]');const buttons=[...nav.querySelectorAll('button')];const last=buttons.at(-1);const navRect=nav.getBoundingClientRect();const lastRect=last?.getBoundingClientRect();return JSON.stringify({navW:nav.clientWidth,navScroll:nav.scrollWidth,ringInNav:!!lastRect&&lastRect.left-2>=navRect.left-0.5&&lastRect.right+2<=navRect.right+0.5&&lastRect.top-2>=navRect.top-0.5&&lastRect.bottom+2<=navRect.bottom+0.5,more:buttons.find((b)=>b.getAttribute('aria-label')?.startsWith('Show '))?.getAttribute('aria-label')||null,names:buttons.map((b)=>b.innerText.trim()),labels:buttons.map((b)=>{const s=b.querySelector('span');return {text:b.innerText.trim(),sw:s?.scrollWidth??0,cw:s?.clientWidth??0}})})})()`,
            ),
          ) as {
            navW: number;
            navScroll: number;
            ringInNav: boolean;
            more: string | null;
            names: string[];
            labels: { text: string; sw: number; cw: number }[];
          };
        const hidden = (value: string | null): number => Number(value?.match(/^Show (\d+) hidden/)?.[1] || 0);
        const fits = (state: { navW: number; navScroll: number }): boolean => state.navScroll <= state.navW + 1;
        const ringFits = (state: { ringInNav: boolean }): boolean => state.ringInNav;
        const labelFits = (state: { labels: { text: string; sw: number; cw: number }[] }, name: string): boolean => {
          const label = state.labels.find((entry) => entry.text === name);
          return !!label && label.sw <= label.cw + 1;
        };

        const narrow = await crumbs();
        assert.ok(fits(narrow), "820px breadcrumb fits");
        assert.ok(narrow.names.includes(parent), "820px keeps the parent");
        assert.ok(narrow.names.includes(current), "820px keeps the current folder");
        assert.ok(labelFits(narrow, parent), "820px parent label is readable");
        assert.ok(labelFits(narrow, current), "820px current label is readable");
        assert.ok(ringFits(narrow), "820px keeps the last crumb's focus-ring gutter");
        assert.ok(narrow.more, "820px shows an overflow button");

        const wideWidth = Math.min(1280, await ui.read<number>("screen.availWidth"));
        assert.ok(wideWidth >= 1000, `screen is wide enough for the wide breadcrumb case (${wideWidth}px)`);
        await resizeAndSettle(ui, wideWidth, 600);
        assert.equal(await ui.read<number>("window.innerWidth"), wideWidth, `window is ${wideWidth}px wide`);
        const wide = await crumbs();
        assert.ok(fits(wide), `${wideWidth}px breadcrumb fits`);
        assert.ok(hidden(wide.more) < hidden(narrow.more), `${wideWidth}px hides fewer folders than 820px`);
        assert.ok(labelFits(wide, parent), `${wideWidth}px parent label is readable`);
        assert.ok(labelFits(wide, current), `${wideWidth}px current label is readable`);
        assert.ok(ringFits(wide), `${wideWidth}px keeps the last crumb's focus-ring gutter`);

        await resizeAndSettle(ui, 820, 600);
        assert.equal(await ui.read<number>("window.innerWidth"), 820, "window is 820px wide again");
        await ui.read(
          `(()=>{const nav=document.querySelector('[data-pane="left"] nav[aria-label=Path]');nav.parentElement.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));return true})()`,
        );
        await ui.wait(`!!document.querySelector('[data-pane="left"] input')`, "path editor");
        await resizeAndSettle(ui, wideWidth, 600);
        await ui.key("Escape");
        await ui.wait(`!document.querySelector('[data-pane="left"] input')`, "escape closed the editor");
        await rafSettle(ui);
        assert.equal(await ui.read<number>("window.innerWidth"), wideWidth, `window is ${wideWidth}px after escape`);
        const afterEscapeWide = await crumbs();
        assert.ok(fits(afterEscapeWide), `breadcrumb refits at ${wideWidth} after escape`);
        assert.ok(ringFits(afterEscapeWide), `escape keeps the last crumb's focus-ring gutter at ${wideWidth}`);
        assert.equal(hidden(afterEscapeWide.more), hidden(wide.more), "escape observes the wide row");
        await resizeAndSettle(ui, 820, 600);
        assert.equal(await ui.read<number>("window.innerWidth"), 820, "window is 820px after escape");
        const afterEscape = await crumbs();
        assert.ok(fits(afterEscape), "breadcrumb refits after escape");
        assert.ok(ringFits(afterEscape), "escape keeps the last crumb's focus-ring gutter at 820px");
        assert.equal(hidden(afterEscape.more), hidden(narrow.more), "escape observes the resized row");
        assert.ok(labelFits(afterEscape, parent) && labelFits(afterEscape, current), "escape keeps labels readable");

        await ui.read(
          `(()=>{const nav=document.querySelector('[data-pane="left"] nav[aria-label=Path]');nav.parentElement.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));return true})()`,
        );
        await ui.wait(`!!document.querySelector('[data-pane="left"] input')`, "path editor again");
        await resizeAndSettle(ui, wideWidth, 600);
        await ui.read("(()=>{document.querySelector('[data-pane=\"left\"] input').form.requestSubmit();return true})()");
        await ui.wait(`!document.querySelector('[data-pane="left"] input')`, "same-path submit closed the editor");
        await rafSettle(ui);
        assert.equal(await ui.read<number>("window.innerWidth"), wideWidth, `window is ${wideWidth}px after submit`);
        const afterSubmitWide = await crumbs();
        assert.ok(fits(afterSubmitWide), `breadcrumb refits at ${wideWidth} after same-path submit`);
        assert.ok(ringFits(afterSubmitWide), `submit keeps the last crumb's focus-ring gutter at ${wideWidth}`);
        assert.equal(hidden(afterSubmitWide.more), hidden(wide.more), "submit observes the wide row");
        await resizeAndSettle(ui, 820, 600);
        assert.equal(await ui.read<number>("window.innerWidth"), 820, "window is 820px after submit");
        const afterSubmit = await crumbs();
        assert.ok(fits(afterSubmit), "breadcrumb refits after same-path submit");
        assert.ok(ringFits(afterSubmit), "submit keeps the last crumb's focus-ring gutter at 820px");
        assert.equal(hidden(afterSubmit.more), hidden(narrow.more), "submit observes the resized row");
        assert.ok(labelFits(afterSubmit, parent) && labelFits(afterSubmit, current), "submit keeps labels readable");
      },
    ],
    [
      "transfer live region mounts before the queue",
      async (ui) => {
        assert.equal(await ui.read<boolean>(`!!document.querySelector('[data-transfer-announcer][aria-live="polite"]')`), true);
        assert.equal(await ui.read<number>(`document.querySelectorAll('section[aria-label="Transfer queue"]').length`), 0);
      },
    ],
    [
      "sidebar footer: Settings and Update are keyboard reachable",
      async (ui) => {
        const footer = `document.querySelector('[role=group][aria-label="Sidebar actions"]')`;
        await ui.wait(`!!${footer}`, "sidebar footer");
        const layout = JSON.parse(
          await ui.read<string>(
            `(()=>{const f=${footer};const a=document.querySelector('aside[aria-label="Locations and connections"]');const r=f.getBoundingClientRect();const ar=a.getBoundingClientRect();return JSON.stringify({visible:r.width>0&&r.height>0,bottom:Math.round(r.bottom),asideBottom:Math.round(ar.bottom)})})()`,
          ),
        ) as { visible: boolean; bottom: number; asideBottom: number };
        assert.equal(layout.visible, true);
        assert.ok(layout.bottom <= layout.asideBottom, "footer sits inside the sidebar");

        await ui.button("Settings");
        await ui.wait("!!document.querySelector('#pref-show-hidden')", "settings opened from the footer");
        await ui.key("Escape");
        await ui.wait("!document.querySelector('[role=dialog]')", "settings closed");
        await until(
          async () => (await ui.read<string>("document.activeElement?.getAttribute('aria-label')")) === "Settings",
          "focus returned to the footer Settings button",
        );

        await ui.key("Tab");
        assert.match(
          await ui.read<string>("document.activeElement?.getAttribute('aria-label') ?? ''"),
          /^(Check for updates|Crane is up to date|Crane .+ is available|Couldn't reach|Checking for updates)/,
        );
        await ui.key("Tab");
        assert.ok((await ui.read<string>("document.activeElement?.innerText ?? ''")).includes("Connect to Server"));
      },
    ],
    [
      "local pane refreshes itself without a manual Refresh",
      async (ui) => {
        const dir = join(root, "live-refresh");
        await mkdir(dir);
        await writeFile(join(dir, "existing.txt"), "x");
        await ui.go(dir);
        await ui.wait(`!!(${row("existing.txt")})`, "initial live folder");

        let busy = false;
        await writeFile(join(dir, "appeared.txt"), "x");
        await until(
          async () => {
            busy ||= await ui.read<boolean>(`!!document.querySelector('[data-pane="left"][aria-busy="true"]')`);
            return ui.read<boolean>(`!!(${row("appeared.txt")})`);
          },
          "new row appears without Refresh",
          3000,
        );
        assert.equal(busy, false, "a quiet refresh must not mark the pane busy");
      },
    ],
    [
      "update button rechecks and spins",
      async (ui) => {
        const status = `document.querySelector('[data-update-status]')?.dataset.updateStatus`;
        const spinProbe =
          `(()=>{const b=document.querySelector('[data-spinning]');const svg=b?.querySelector('svg');` +
          `const style=svg?getComputedStyle(svg):null;const anim=svg?.getAnimations()[0];` +
          `return JSON.stringify({spinning:!!b,animation:style?style.animationName:null,opacity:style?style.opacity:null,play:anim?anim.playState:null,time:anim?Math.round(anim.currentTime??-1):-1})})()`;
        await ui.wait(`!!document.querySelector('[data-update-status]')`, "update button");
        // run.ts fakes every check (result current after 400 ms), so the button
        // always settles on idle here no matter what GitHub really serves.
        await ui.wait(`${status}==='idle'`, "update button idle before the first check", 20000);

        // Pin no-preference first so the rotation check cannot inherit a
        // host-level Reduce Motion; the emulation is cleared again below.
        await ui.call("Emulation.setEmulatedMedia", {
          features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
        });
        let clickedAt = 0;
        void clickedAt;
        try {
          clickedAt = Date.now();
          await ui.click(`document.querySelector('[data-update-status]')`);
          await ui.wait(`${status}==='checking'`, "first check starts the spin", 2000);
          const spinning = JSON.parse(await ui.read<string>(spinProbe)) as {
            spinning: boolean;
            animation: string | null;
            opacity: string | null;
            play: string | null;
            time: number;
          };
          assert.ok(spinning.spinning, "the click marks the button spinning");
          assert.notEqual(spinning.animation, "none", "the refresh icon rotates while checking");
          assert.equal(spinning.play, "running", "the spin animation is actually running");
          // Real rotation, not just an assigned rule: the running animation's
          // own clock must advance between two samples.
          await delay(400);
          const later = JSON.parse(await ui.read<string>(spinProbe)) as typeof spinning;
          assert.ok(later.time > spinning.time, `the spin animation advances (${spinning.time} -> ${later.time})`);

          await ui.call("Emulation.setEmulatedMedia", {
            features: [{ name: "prefers-reduced-motion", value: "reduce" }],
          });
          await ui.wait(`matchMedia('(prefers-reduced-motion: reduce)').matches===true`, "Reduce Motion emulated");
          // CDP flips matchMedia at once but restyles on the next recalc, so a
          // sample taken immediately still sees the old opacity.
          await delay(100);
          const frozen = JSON.parse(await ui.read<string>(spinProbe)) as typeof spinning;
          assert.ok(frozen.spinning, "still checking under Reduce Motion");
          assert.equal(frozen.animation, "none", "Reduce Motion freezes the refresh icon");
          assert.ok(Math.abs(Number(frozen.opacity) - 0.7) < 0.01, `Reduce Motion dims the icon to 70%, got ${frozen.opacity}`);
        } finally {
          await ui.call("Emulation.setEmulatedMedia", { features: [] });
        }
        // A healthy request settles cleanly; we already verified the spinning
        // animation advances and Reduce Motion freezes/dims it.
        await ui.wait(`['idle','available','checking'].includes(${status})`, "update check active");
      },
    ],
    [
      "Settings: speed limit field, persistence and the transfer panel gauge",
      async (ui) => {
        const checked = `document.getElementById('pref-speed-limit')?.checked===true || document.getElementById('pref-speed-limit')?.getAttribute('aria-checked')==='true'`;
        const value = "document.getElementById('pref-speed-limit-value')?.value";
        const unitLabel = "document.getElementById('pref-speed-limit-value')?.parentElement?.lastElementChild?.textContent";
        const selectedUnit =
          "document.querySelector('#pref-speed-unit [role=radio][aria-checked=true]')?.getAttribute('data-value')";
        await ui.button("Settings");
        await ui.wait("!!document.querySelector('[role=dialog]')", "Settings open");
        await ui.button("Transfers");
        assert.equal(await ui.read(checked), false, "speed limit starts off");
        assert.equal(await ui.read("!!document.getElementById('pref-speed-limit-value')"), false, "number hidden while off");
        assert.equal(await ui.read<string>(selectedUnit), "bits", "speed units default to bits");
        assert.equal(
          await ui.read("document.body.innerText.includes('Server-to-server copies run at about half the limit')"),
          true,
          "description explains the half-speed server-to-server note",
        );

        await ui.click(`document.querySelector('label[for="pref-speed-limit"]')`);
        await ui.wait(`${checked} && ${value}==='100' && ${unitLabel}==='Mbps'`, "first enable shows 100 Mbps");
        await ui.fill("document.getElementById('pref-speed-limit-value')", "0.8");
        await ui.key("Tab");
        await ui.wait(`${value}==='0.8'`, "decimal accepted");
        await ui.fill("document.getElementById('pref-speed-limit-value')", "0.5");
        await ui.key("Tab");
        await ui.wait(`${value}==='0.8'`, "below-min typed value reverts on blur");
        await ui.fill("document.getElementById('pref-speed-limit-value')", "9000");
        await ui.key("Tab");
        await ui.wait(`${value}==='0.8'`, "above-max typed value reverts on blur");
        await ui.button("Increase speed limit");
        await ui.wait(`${value}==='0.9'`, "stepper uses 0.1 below 1 Mbps");
        await ui.button("Increase speed limit");
        await ui.wait(`${value}==='1'`, "stepper reaches 1 Mbps");
        await ui.button("Decrease speed limit");
        await ui.wait(`${value}==='0.9'`, "decrement from 1 Mbps uses 0.1");
        await ui.fill("document.getElementById('pref-speed-limit-value')", "50");
        await ui.key("Tab");
        await ui.wait(`${value}==='50'`, "limit set to 50 Mbps without snapping");
        await ui.click(`document.querySelector('#pref-speed-unit [data-value="bytes"]')`);
        await ui.wait(
          `${selectedUnit}==='bytes' && ${value}==='6.25' && ${unitLabel}==='MB/s'`,
          "50 Mbps converts to 6.25 MB/s before restart",
        );

        await ui.key("Escape");
        await ui.wait("!document.querySelector('[role=dialog]')", "Settings closed");

        const dir = join(root, "speed-limit-panel");
        const { id } = await pausedLocalCopy(ui, dir);
        const gauge =
          'document.querySelector(\'section[aria-label="Transfer queue"] [role=img][aria-label^="Speed limited to"]\')';
        await ui.wait(`!!(${gauge})`, "gauge in the expanded header");
        const colors = await ui.read<{ actual: string; expected: string } | null>(`(() => {
          const el = ${gauge};
          if (!el) return null;
          const probe = document.createElement('span');
          probe.style.color = 'var(--pill-text2)';
          document.body.appendChild(probe);
          const expected = getComputedStyle(probe).color;
          const actual = getComputedStyle(el).color;
          probe.remove();
          return { actual, expected };
        })()`);
        assert.ok(colors && colors.actual === colors.expected, `gauge uses secondary gray: ${JSON.stringify(colors)}`);
        assert.equal(await ui.read<string>(`${gauge}.getAttribute('aria-label')`), "Speed limited to 6.25 MB/s");
        await ui.wait(`(() => { const el = ${gauge}; el.focus(); return document.activeElement === el; })()`, "gauge focused");
        await ui.wait(
          `[...document.querySelectorAll('[data-slot="tooltip-content"]')].some((e) => e.textContent?.includes('Speed limited to 6.25 MB/s'))`,
          "gauge tooltip names the limit in MB/s",
        );

        await ui.button("Settings");
        await ui.wait("!!document.querySelector('[role=dialog]')", "Settings open to switch back to bits");
        await ui.button("Transfers");
        await ui.click(`document.querySelector('#pref-speed-unit [data-value="bits"]')`);
        await ui.wait(`${selectedUnit}==='bits' && ${value}==='50' && ${unitLabel}==='Mbps'`, "6.25 MB/s restores 50 Mbps");
        await ui.key("Escape");
        await ui.wait("!document.querySelector('[role=dialog]')", "Settings closed in bits mode");
        assert.equal(await ui.read<string>(`${gauge}.getAttribute('aria-label')`), "Speed limited to 50 Mbps");
        await ui.wait(
          `(() => { const el = ${gauge}; el.blur(); el.focus(); return document.activeElement === el; })()`,
          "gauge refocused",
        );
        await ui.wait(
          `[...document.querySelectorAll('[data-slot="tooltip-content"]')].some((e) => e.textContent?.includes('Speed limited to 50 Mbps'))`,
          "gauge tooltip names the limit in Mbps",
        );

        await ui.button("Collapse transfers");
        await ui.wait(`!(${button("Collapse transfers")})`, "panel collapsed");
        await ui.wait(`!!(${gauge})`, "gauge remains on the collapsed card");

        await ui.button("Settings");
        await ui.wait("!!document.querySelector('[role=dialog]')", "Settings open to disable");
        await ui.button("Transfers");
        await ui.click(`document.querySelector('label[for="pref-speed-limit"]')`);
        await ui.wait(`!(${checked})`, "speed limit switched off");
        await ui.key("Escape");
        await ui.wait("!document.querySelector('[role=dialog]')", "Settings closed after disabling");
        await ui.wait(`!(${gauge})`, "gauge disappears when the limit is off");

        await ui.call("Runtime.evaluate", {
          expression: `window.crane.transfer.cancel(${JSON.stringify(id)})`,
          awaitPromise: true,
        });
        await rm(dir, { recursive: true, force: true });
      },
    ],
    [
      "two local panes: Shift+Cmd+K, independent state, copy, move, live refresh and same folder",
      async (ui) => {
        const a = join(root, "two-a");
        const b = join(root, "two-b");
        await mkdir(a, { recursive: true });
        await mkdir(b, { recursive: true });
        await writeFile(join(a, "copy.txt"), "copy-content");
        await writeFile(join(a, "move.txt"), "move-content");
        await writeFile(join(b, "b.txt"), "b");

        assert.equal(await ui.read(`!!${openLocalButton}`), true, "the button shows with one Local pane");
        assert.equal(await ui.read(`!!document.querySelector('[data-pane="right"]')`), false, "no right pane at launch");
        await openSecondLocalPane(ui);
        await until(
          async () => ui.read<boolean>("document.activeElement.closest('[data-pane=\"right\"]')!==null"),
          "the new Local pane is active and focused",
        );

        // A second shortcut changes nothing.
        await ui.nativeAsync(twoLocalShortcut);
        await delay(80);
        assert.equal(await ui.read<number>("document.querySelectorAll('[data-pane]').length"), 2, "still two panes");
        assert.equal(await ui.read("!!document.querySelector('[role=dialog]')"), false, "no dialog or confirm");

        await ui.go(a, "left");
        await ui.go(b, "right");
        await ui.select("copy.txt", "left");
        assert.equal(await ui.read(selected), 1, "the left selection is kept");
        assert.equal(
          await ui.read(`document.querySelectorAll('[data-pane="right"] [aria-selected="true"]').length`),
          0,
          "the right selection is separate",
        );

        // F5 copy & F6 move + Cmd+Z undo across the two local panes.
        await ui.key("F5");
        await until(
          async () => (await readFile(join(b, "copy.txt"), "utf8").catch(() => "")) === "copy-content",
          "F5 copy lands",
        );
        await ui.select("move.txt", "left");
        await ui.key("F6");
        await until(
          async () => (await readFile(join(b, "move.txt"), "utf8").catch(() => "")) === "move-content",
          "F6 move lands",
        );
        await ui.wait(`!(${row("move.txt", "left")})`, "move reflected in source pane");
        await ui.key("z", 4);
        await until(
          async () => (await readFile(join(a, "move.txt"), "utf8").catch(() => "")) === "move-content",
          "Cmd+Z restores",
        );

        // Same-folder F6 does nothing.
        await ui.go(b, "left");
        await ui.select("b.txt", "left");
        await ui.key("F6");
        await delay(120);
        assert.equal(await readFile(join(b, "b.txt"), "utf8"), "b", "F6 in the same folder does nothing");
      },
    ],
    [
      "two local panes: shell survival, exit on close, focus follow and Cmd+W",
      async (ui) => {
        const a = join(root, "two-shell-a");
        const b = join(root, "two-shell-b");
        await mkdir(a, { recursive: true });
        await mkdir(b, { recursive: true });
        await openSecondLocalPane(ui);
        await ui.go(a, "left");
        await ui.go(b, "right");

        // Open shells in both panes so we can test survival + focus follow + shell exit in one pass.
        await ui.click(`${pane("right")}.querySelector('[aria-label="Open Terminal"]')`);
        await ui.wait(`!!${pane("right")}.querySelector('.xterm-rows')`, "right terminal opens", 10000);
        assert.equal(await ui.read(`${grid("left")}.getBoundingClientRect().height>0`), true, "the left pane stays on Files");
        // Boot the left shell concurrently while the right shell finishes initializing.
        await ui.click(`${pane("left")}.querySelector('[aria-label="Open Terminal"]')`);
        await ui.wait(`!!${pane("left")}.querySelector('.xterm-rows')`, "left terminal opens", 10000);

        await until(
          async () =>
            (await ui.read<string>(`${pane("right")}.querySelector('.xterm-rows')?.innerText ?? ''`)).trim().length > 0,
          "right prompt appears",
          10000,
        );
        await ui.click(`${pane("right")}.querySelector('.xterm')`);
        const realB = await realpath(b);
        await ui.call("Input.insertText", { text: "pwd && echo two-pane-marker && echo two-pane-pid=$$" });
        await ui.key("Enter");
        const rightPwd = `${pane("right")}.querySelector('.xterm-rows')?.innerText.replaceAll('\\n','')`;
        await ui.wait(
          `(${rightPwd}.includes(${JSON.stringify(b)}) || ${rightPwd}.includes(${JSON.stringify(realB)})) && ${pane("right")}.querySelector('.xterm-rows').innerText.includes('two-pane-marker')`,
          "pwd and marker printed",
          10000,
        );
        const rightPid = await shellPid(ui, "right", "two-pane-pid");

        // Shift+Cmd+K must reach the menu, not xterm's clear binding.
        await ui.nativeAsync(twoLocalShortcut);
        await delay(120);
        assert.equal(
          await ui.read(`${pane("right")}.querySelector('.xterm-rows').innerText.includes('two-pane-marker')`),
          true,
          "Shift+Cmd+K did not clear the terminal",
        );

        // Record the left shell's PID, then close the left pane:
        // left's shell must exit while right's shell moves left and keeps focus + scrollback.
        await until(
          async () =>
            (await ui.read<string>(`${pane("left")}.querySelector('.xterm-rows')?.innerText ?? ''`)).trim().length > 0,
          "left prompt appears",
          10000,
        );
        await ui.click(`${pane("left")}.querySelector('.xterm')`);
        await ui.call("Input.insertText", { text: "echo closing-pid=$$" });
        await ui.key("Enter");
        const closingPid = await shellPid(ui, "left", "closing-pid");
        assert.equal(processExists(closingPid), true, "the left shell is running before close");

        await ui.nativeAsync('keystroke "w" using command down');
        await ui.wait(`!document.querySelector('[data-pane="right"]')`, "the right slot closes");
        await ui.wait(`!!${openLocalButton}`, "the toolbar button returns");
        await until(async () => !processExists(closingPid), "the closed pane's shell exits", 10000);
        await ui.wait(
          `${pane("left")}.querySelector('nav[aria-label=Path]').innerText.includes('two-shell-b')`,
          "the surviving pane moved to the left slot",
        );
        await until(
          async () =>
            (await ui.read<string>(`${pane("left")}.querySelector('.xterm-rows')?.innerText ?? ''`)).includes(
              "two-pane-marker",
            ),
          "the shell and its scrollback moved with the pane",
          10000,
        );
        assert.equal(
          await ui.read(`${pane("left")}.querySelector('.xterm-rows').innerText.includes('two-pane-pid=${rightPid}')`),
          true,
          "the same shell process survived the move",
        );
        await until(
          async () =>
            ui.read<boolean>(
              "document.activeElement?.classList.contains('xterm-helper-textarea') && document.activeElement?.closest('[data-pane=\"left\"]')!==null",
            ),
          "focus is in the surviving shell",
          5000,
        );
        assert.equal(await ui.read<boolean>("document.activeElement===document.body"), false, "focus is not on the body");

        // Verify Show Files / ⌃` survival and clean exit toast on the surviving shell.
        await ui.button("Show Files", pane("left"));
        await ui.wait(`${pane("left")}.querySelector('[role=grid]').getBoundingClientRect().height>0`, "file list returns");
        await ui.nativeAsync('keystroke "`" using control down');
        await ui.wait(
          `!${pane("left")}.querySelector('[role=grid]').getBoundingClientRect().height && ${pane("left")}.querySelector('.xterm-rows').innerText.includes('two-pane-marker')`,
          "terminal returns with scrollback",
        );
        await ui.click(`${pane("left")}.querySelector('.xterm')`);
        await ui.key("d", 2);
        await ui.wait("document.body.innerText.includes('Terminal session ended')", "ended toast", 15000);
        await ui.wait(
          `${pane("left")}.querySelector('[role=grid]').getBoundingClientRect().height>0`,
          "files after shell exit",
        );
      },
    ],
    [
      "two local panes: sidebar Open in New Pane",
      async (ui) => {
        await ui.button("Show Files", pane("left")).catch(() => undefined);
        await chooseFromNativeMenu(ui, settingsRow("Downloads"), "Open in New Pane", "right-click");
        await ui.wait(`!!document.querySelector('[data-pane="right"] [role="grid"]')`, "Open in New Pane creates the pane");
        await ui.wait(
          `${pane("right")}.querySelector('nav[aria-label=Path]').innerText.includes('Downloads')`,
          "the new pane opens Downloads",
        );
        assert.equal(await ui.read(`!!${openLocalButton}`), false, "the button hides with two Local panes");

        await ui.nativeAsync('keystroke "w" using command down');
        await ui.wait(`!document.querySelector('[data-pane="right"]')`, "Cmd+W closes it again");
      },
    ],
    [
      "bookmarks: keyboard create, cancel, duplicate, reorder, relaunch, open, rename and remove",
      async (ui) => {
        const alpha = join(root, "bookmarks", "alpha");
        const deep = join(
          root,
          "bookmarks",
          "a-very-long-folder-name-for-truncation",
          "nested-project-folder-with-a-long-name",
        );
        await mkdir(alpha, { recursive: true });
        await mkdir(deep, { recursive: true });
        await writeFile(join(alpha, "alpha-marker.txt"), "alpha");
        await writeFile(join(deep, "deep-marker.txt"), "deep");
        const add = `document.querySelector('aside [aria-label="Bookmark This Folder…"]')`;
        const rows = `[...document.querySelectorAll('aside [data-bookmark-id]')]`;
        const labels = `${rows}.map(e=>e.getAttribute('aria-label'))`;
        const bookmarkRow = (label: string): string =>
          `${rows}.find(e=>e.getAttribute('aria-label').startsWith(${JSON.stringify(`${label},`)}))`;
        const dialogOpen = "!!document.querySelector('[role=dialog]')";
        const toast = (text: string): string => `document.body.innerText.includes(${JSON.stringify(text)})`;

        await ui.wait("document.body.innerText.includes('No bookmarks yet')", "empty bookmarks row");

        // Keyboard create: the section's + button bookmarks the active pane's folder.
        await ui.go(alpha);
        await pressEnterOn(ui, add);
        await ui.wait(`${dialogOpen} && document.body.innerText.includes('Bookmark This Folder')`, "bookmark dialog");
        assert.equal(await ui.read(`document.activeElement===${dialogInput}`), true, "the name field has focus");
        assert.equal(await ui.read(`${dialogInput}.value`), "alpha", "the label defaults to the folder name");
        // The temp root may be reached through /private, so compare the tail.
        const shownPath = await ui.read<string>(`document.querySelector('[data-testid=bookmark-dialog-path]').innerText`);
        assert.ok(shownPath.startsWith("/") && shownPath.endsWith("/bookmarks/alpha"), "the dialog shows the full path");
        assert.equal(await ui.read("document.querySelector('[role=dialog]').innerText.includes('This Mac')"), true);
        await ui.fill(dialogInput, "Alpha work");
        await pressEnterOn(ui, dialogInput);
        await ui.wait(`!(${dialogOpen}) && !!(${bookmarkRow("Alpha work")})`, "bookmark created");
        assert.equal(await ui.read(`${bookmarkRow("Alpha work")}.getAttribute('aria-current')`), "location");

        // Cancel stores nothing.
        await ui.go(deep);
        await pressEnterOn(ui, add);
        await ui.wait(dialogOpen, "bookmark dialog again");
        await ui.key("Escape");
        await ui.wait(`!(${dialogOpen})`, "dialog cancelled");
        assert.equal(await ui.read(`${rows}.length`), 1, "Cancel creates no bookmark");

        // A long folder name truncates in the row and keeps its full path in the accessible description.
        await pressEnterOn(ui, add);
        await ui.wait(dialogOpen, "bookmark dialog for the deep folder");
        await pressEnterOn(ui, dialogInput);
        const longLabel = "nested-project-folder-with-a-long-name";
        await ui.wait(`!(${dialogOpen}) && !!(${bookmarkRow(longLabel)})`, "deep bookmark created");
        const geometry = JSON.parse(
          await ui.read<string>(
            `(()=>{const b=${bookmarkRow(longLabel)};const label=b.querySelector('span');const r=b.getBoundingClientRect();return JSON.stringify({h:r.height,truncated:label.scrollWidth>label.clientWidth,description:b.getAttribute('aria-description'),title:b.title})})()`,
          ),
        ) as { h: number; truncated: boolean; description: string; title: string };
        assert.equal(Math.round(geometry.h), 28, "bookmark rows are 28px");
        assert.ok(geometry.truncated, "a long label truncates");
        const deepTail = deep.slice(join(root, "bookmarks").length);
        assert.ok(geometry.description.includes(deepTail), "the full path is in the accessible description");
        assert.ok(geometry.title.includes(deepTail), "the full path is in the tooltip");

        // The same folder again reports the existing bookmark instead of duplicating it.
        await ui.go(alpha);
        await pressEnterOn(ui, add);
        await ui.wait(dialogOpen, "duplicate dialog");
        await pressEnterOn(ui, dialogInput);
        await ui.wait(toast("Already bookmarked as “Alpha work”"), "duplicate reported by its existing name");
        assert.equal(await ui.read(`${rows}.length`), 2, "no duplicate bookmark");

        // Option-Up moves the focused bookmark and keeps focus on it. The closing dialog
        // hands focus back to its trigger, so focus the row only once that has happened.
        await ui.wait(`!(${dialogOpen})`, "duplicate dialog closed");
        await until(async () => {
          const row = bookmarkRow(longLabel);
          if (!(await ui.read<boolean>(`(()=>{const b=${row};b.focus();return document.activeElement===b})()`))) return false;
          await delay(100);
          return ui.read<boolean>(`document.activeElement===${row}`);
        }, "bookmark row focused");
        await ui.key("ArrowUp", 1);
        await ui.wait(`${labels}[0].startsWith(${JSON.stringify(longLabel)})`, "Option-Up reorders");
        await ui.wait(`document.activeElement===${bookmarkRow(longLabel)}`, "focus follows the moved bookmark");

        // The order survives a relaunch with the same profile.
        await ui.close();
        await ui.start();
        await ui.wait(`${rows}.length===2`, "bookmarks after relaunch");
        assert.deepEqual(
          await ui.read<string[]>(`${labels}.map(l=>l.split(',')[0])`),
          [longLabel, "Alpha work"],
          "order persisted",
        );

        // Return opens a bookmark in the local pane.
        await ui.go(join(root, "bookmarks"));
        await pressEnterOn(ui, bookmarkRow("Alpha work"));
        await ui.wait(`!!(${row("alpha-marker.txt")})`, "the bookmark opened its folder");

        // Rename and remove through the row's native menu.
        await chooseFromNativeMenu(ui, bookmarkRow("Alpha work"), "Edit Bookmark…", "right-click");
        await ui.wait(`${dialogOpen} && document.body.innerText.includes('Edit Bookmark')`, "edit dialog");
        await ui.fill(dialogInput, "Alpha renamed");
        await pressEnterOn(ui, dialogInput);
        await ui.wait(`!(${dialogOpen}) && !!(${bookmarkRow("Alpha renamed")})`, "bookmark renamed");
        for (const label of ["Alpha renamed", longLabel]) {
          await chooseFromNativeMenu(ui, bookmarkRow(label), "Remove Bookmark", "right-click");
          await ui.wait(`!(${bookmarkRow(label)})`, `${label} removed`);
        }
        await ui.wait("document.body.innerText.includes('No bookmarks yet')", "empty again");
        assert.equal(await readFile(join(alpha, "alpha-marker.txt"), "utf8"), "alpha", "removing kept the folder");
        assert.equal(await readFile(join(deep, "deep-marker.txt"), "utf8"), "deep", "removing kept the folder");
      },
    ],
    [
      "compare folders: availability, scan, defaults, keyboard, filters, 10,000 rows, direction and close",
      async (ui) => {
        const base = join(root, "compare");
        const src = join(base, "src");
        const dest = join(base, "dest");
        await mkdir(join(src, "bulk"), { recursive: true });
        await mkdir(join(dest, "clash"), { recursive: true });
        await writeFile(join(src, "new-only.txt"), "new");
        await writeFile(join(src, "changed.txt"), "changed on the source side");
        await writeFile(join(dest, "changed.txt"), "old");
        await writeFile(join(src, "same.txt"), "same");
        await writeFile(join(dest, "same.txt"), "same");
        const stamp = new Date("2026-01-02T03:04:05Z");
        await utimes(join(src, "same.txt"), stamp, stamp);
        await utimes(join(dest, "same.txt"), stamp, stamp);
        await writeFile(join(src, "clash"), "a file where the destination has a folder");
        await writeFile(join(src, ".hidden.txt"), "hidden");
        await writeFile(join(dest, "old.txt"), "only in the destination");
        await writeFile(join(dest, "x.crane-part"), "staging");
        for (let start = 0; start < 10000; start += 500)
          await Promise.all(
            Array.from({ length: 500 }, (_, i) =>
              writeFile(join(src, "bulk", `f-${String(start + i).padStart(5, "0")}.txt`), ""),
            ),
          );
        const label = "Compare Folders…";
        const more = (id: string): string => `${pane(id)}.querySelector('[aria-label="More"]')`;
        const dialog = "document.querySelector('[data-testid=comparison-dialog]')";
        const inDialog = (sel: string): string => `${dialog}?.querySelector(${JSON.stringify(sel)})`;
        const text = (sel: string): Promise<string> => ui.read<string>(`${inDialog(sel)}?.innerText ?? ''`);
        const status = inDialog("[data-testid=comparison-status]");
        const execute = inDialog("[data-testid=comparison-execute]");
        const cmpRow = (path: string): string =>
          `[...${dialog}.querySelectorAll('[data-testid=comparison-rows] [role=row]')].find(r=>r.querySelector('[title]')?.title===${JSON.stringify(path)})`;
        const renderedRows = `${dialog}.querySelectorAll('[data-testid=comparison-rows] [role=row]').length`;
        const selection = (): Promise<string> => text("[data-testid=comparison-selection]");
        const inspect = async (
          expression: string,
          via: "keyboard" | "right-click",
        ): Promise<{ enabled: boolean; help: string; title: string }> =>
          JSON.parse(await chooseFromNativeMenu(ui, expression, label, via, "inspect")) as {
            enabled: boolean;
            help: string;
            title: string;
          };

        // One pane: the pane context menu shows the item disabled with its reason.
        await ui.go(dest);
        // The reason is the item's second line and its tooltip. macOS 27 folds the second
        // line into the accessibility title. macOS 15 exposes neither, so there only the
        // bare label can be checked; the unit tests in comparison-review.test.tsx cover
        // the reason text on every system.
        const reasonVisible = Number(release().split(".")[0]) >= 27;
        const showsReason = (item: { help: string; title: string }, reason: string): void => {
          const shown = item.title === `${label}, ${reason}` || item.help === reason;
          const hidden = item.title === label && item.help === "";
          assert.ok(shown || (!reasonVisible && hidden), JSON.stringify(item));
        };
        const single = await inspect(grid(), "right-click");
        assert.equal(single.enabled, false, "Compare Folders is disabled with one pane");
        showsReason(single, "Open a folder in both panes to compare them.");

        // Two panes on the same folder: the More menu shows it disabled with that reason.
        await openSecondLocalPane(ui);
        await ui.go(dest, "right");
        const same = await inspect(more("left"), "keyboard");
        assert.equal(same.enabled, false, "the same folder cannot be compared");
        showsReason(same, "Both panes show the same folder.");

        // Left src, right dest: open from the left More menu with the keyboard.
        await ui.go(src);
        await ui.select("new-only.txt");
        const before = await ui.read<string>(`JSON.stringify({names:${names},selected:${selected}})`);
        await chooseFromNativeMenu(ui, more("left"), label, "keyboard");
        await ui.wait(`!!${dialog}`, "comparison dialog");
        const srcText = await text("[data-testid=comparison-source]");
        const destText = await text("[data-testid=comparison-destination]");
        assert.ok(srcText.includes("Source · Left pane") && srcText.includes("This Mac"), srcText);
        assert.ok(destText.includes("Destination · Right pane") && destText.includes("This Mac"), destText);
        assert.ok((await text("[data-testid=comparison-source] [data-testid=comparison-path]")).endsWith("/compare/src"));
        assert.ok((await text("[data-testid=comparison-destination] [data-testid=comparison-path]")).endsWith("/compare/dest"));

        // While scanning: a running count, Cancel, no percentage, and Copy Selected disabled.
        let sawScanning = false;
        await until(
          async () => {
            const snapshot = JSON.parse(
              await ui.read<string>(
                `JSON.stringify({s:${status}?.innerText??'',d:!!${execute}?.disabled,c:!!${button("Cancel", dialog)}})`,
              ),
            ) as { s: string; d: boolean; c: boolean };
            if (snapshot.s.startsWith("Scanning")) {
              sawScanning = true;
              assert.ok(snapshot.d, "Copy Selected stays disabled while scanning");
              assert.ok(snapshot.c, "Cancel is offered while scanning");
              assert.ok(/entries examined/.test(snapshot.s) && !snapshot.s.includes("%"), snapshot.s);
            }
            return snapshot.s.startsWith("Comparison complete");
          },
          "comparison complete",
          60000,
        );
        assert.ok(sawScanning, "the scan reported progress before completing");
        assert.equal(await ui.read(`!!${execute}?.disabled`), false, "Copy Selected is enabled once complete");
        assert.equal(await ui.read(`!!${button("Cancel", dialog)}`), false, "Cancel goes away once complete");

        // 10,000+ rows are listed but only a window of them is rendered.
        const total = await ui.read<number>(
          `Number(${inDialog("[data-testid=comparison-grid]")}.getAttribute('aria-rowcount'))`,
        );
        assert.ok(total > 10000, `all rows are listed (${total})`);
        assert.ok((await ui.read<number>(renderedRows)) < 200, "only visible rows are rendered");

        // Every column header lines up with its cells, and the last column fits inside the grid.
        const columns = JSON.parse(
          await ui.read<string>(
            `(()=>{const g=${inDialog("[data-testid=comparison-grid]")};const left=s=>[...s].map(e=>Math.round(e.getBoundingClientRect().left));const cells=g.querySelector('[data-testid=comparison-rows] [role=row]').querySelectorAll('[role=gridcell]');const last=cells[cells.length-1].getBoundingClientRect();return JSON.stringify({heads:left(g.querySelectorAll('[role=columnheader]')),cells:left(cells),fits:last.right<=g.getBoundingClientRect().right})})()`,
          ),
        ) as { heads: number[]; cells: number[]; fits: boolean };
        assert.deepEqual(columns.heads, columns.cells, "headers align with their cells");
        assert.ok(columns.fits, "the Status column fits inside the grid");

        // Path order puts bulk/ ahead of the other top-level rows; reverse it to bring them into view.
        const header = (name: string): string =>
          `[...${dialog}.querySelectorAll('[role=columnheader] button')].find(b=>b.innerText.trim().startsWith(${JSON.stringify(name)}))`;
        await ui.click(header("Path"));
        await ui.wait(`!!${cmpRow("new-only.txt")}`, "top-level rows in view");

        // Defaults from the workflow: source-only selected, changed not, conflicts blocked.
        assert.equal(await ui.read(`${cmpRow("new-only.txt")}.getAttribute('aria-selected')`), "true");
        assert.equal(await ui.read(`${cmpRow("changed.txt")}.getAttribute('data-action')`), "replace");
        assert.equal(await ui.read(`${cmpRow("changed.txt")}.getAttribute('aria-selected')`), "false");
        assert.equal(await ui.read(`${cmpRow("clash")}.getAttribute('data-action')`), "blocked");
        assert.equal(await ui.read(`!!${cmpRow("x.crane-part")}`), false, "staging files are excluded");
        const notes = await text("[data-testid=comparison-notes]");
        assert.ok(
          notes.includes("Hidden files are included.") && notes.includes("1 staging file (.crane-part) excluded."),
          notes,
        );
        const defaults = await selection();
        assert.ok(defaults === "10,003 selected", defaults);

        // Keyboard: Home moves to the first row; Space leaves an unselectable row alone.
        const gridEl = inDialog("[data-testid=comparison-grid]");
        const cursorRow = `document.getElementById(${gridEl}.getAttribute('aria-activedescendant'))`;
        await ui.read(`(()=>{const g=${gridEl};g.focus();return document.activeElement===g})()`);
        await pressKey(ui, "Home");
        await ui.wait(`${cursorRow}?.querySelector('[title]')?.title==='same.txt'`, "Home moves to the first row");
        await pressKey(ui, " ");
        await rafSettle(ui);
        assert.equal(await selection(), defaults, "Space does nothing on a row with nothing to copy");
        // End moves to the last row, the hidden file; Space deselects and reselects it.
        await pressKey(ui, "End");
        await ui.wait(`${cursorRow}?.querySelector('[title]')?.title==='.hidden.txt'`, "End moves to the last row");
        await pressKey(ui, " ");
        await ui.wait(`${cursorRow}.getAttribute('aria-selected')==='false'`, "Space deselects the cursor row");
        assert.equal(await selection(), "10,002 selected");
        await pressKey(ui, " ");
        await ui.wait(`${cursorRow}.getAttribute('aria-selected')==='true'`, "Space selects it again");
        assert.equal(await selection(), defaults);

        // Changed rows can be opted into.
        await pressKey(ui, "Home");
        await ui.wait(`!!${cmpRow("changed.txt")}`, "back at the top");
        await ui.click(`${cmpRow("changed.txt")}.querySelector('[role=checkbox]')`);
        await ui.wait(`${cmpRow("changed.txt")}.getAttribute('aria-selected')==='true'`, "changed row selected");
        assert.ok((await selection()).startsWith("10,004 selected (1 replacing)"));

        // Filters hide rows without changing the selection.
        await ui.click(inDialog('[data-filter="copy"]'));
        await ui.wait(`!${cmpRow("new-only.txt")}`, "source-only rows hidden");
        const filtered = await selection();
        assert.ok(filtered.startsWith("10,004 selected (1 replacing), 10,003 hidden by filters"), filtered);
        await ui.click(inDialog('[data-filter="copy"]'));
        await ui.wait(`!!${cmpRow("new-only.txt")}`, "source-only rows shown again");
        assert.equal(await ui.read(`${cmpRow("new-only.txt")}.getAttribute('aria-selected')`), "true");

        // Sorting by status keeps the selection too.
        await ui.click(
          `[...${dialog}.querySelectorAll('[role=columnheader] button')].find(b=>b.innerText.trim().startsWith('Status'))`,
        );
        assert.ok((await selection()).startsWith("10,004 selected (1 replacing)"));

        // Scrolling to the end reaches the last rows while still rendering a window.
        // The re-sorted list may still settle, so scroll again until the end holds.
        const scroller = inDialog("[data-testid=comparison-rows]");
        await until(async () => {
          await ui.read(`(()=>{const s=${scroller};s.scrollTop=s.scrollHeight;return true})()`);
          await rafSettle(ui);
          return ui.read<boolean>(`${scroller}.scrollTop>100000`);
        }, "scrolled far down");
        assert.ok((await ui.read<number>(renderedRows)) < 200, "still a window of rows at the end");

        // Ascending path order starts with the hidden file, selected like any other.
        await ui.click(header("Path"));
        await ui.read(`(()=>{const s=${inDialog("[data-testid=comparison-rows]")};s.scrollTop=0;return true})()`);
        await ui.wait(`!!${cmpRow(".hidden.txt")}`, "hidden file row in view");
        assert.equal(await ui.read(`${cmpRow(".hidden.txt")}.getAttribute('aria-selected')`), "true");

        // Reversing with the keyboard restarts the scan the other way.
        await ui.read(
          `(()=>{const r=${inDialog("[data-testid=comparison-direction] [aria-checked=true]")};r.focus();return document.activeElement===r})()`,
        );
        await pressKey(ui, "ArrowRight");
        await ui.wait(
          `(${inDialog("[data-testid=comparison-source]")}).innerText.includes('Source · Right pane')`,
          "direction reversed",
        );
        await ui.wait(`(${status}).innerText.startsWith('Comparison complete')`, "reverse comparison complete", 60000);
        // The rescan starts in path order again; reverse it to bring the top-level rows into view.
        await ui.click(header("Path"));
        await ui.wait(`!!${cmpRow("old.txt")}`, "top-level rows in view after reversing");
        assert.ok((await text("[data-testid=comparison-source] [data-testid=comparison-path]")).endsWith("/compare/dest"));
        assert.equal(await ui.read(`${cmpRow("old.txt")}.getAttribute('aria-selected')`), "true", "old.txt now copies");
        assert.equal(await ui.read(`${cmpRow("clash")}.getAttribute('data-action')`), "blocked");

        // Escape closes; focus returns to More and the panes are untouched.
        await ui.key("Escape");
        await ui.ensureVisible();
        await ui.wait(`!${dialog}`, "comparison dialog closed");
        await ui.wait(`document.activeElement===${more("left")}`, "focus returns to the More button");
        assert.equal(await ui.read<string>(`JSON.stringify({names:${names},selected:${selected}})`), before);

        // The right pane's context menu opens it with the right pane as the source; Close returns focus to its grid.
        await ui.click(grid("right"));
        await chooseFromNativeMenu(ui, grid("right"), label, "right-click");
        await ui.wait(`!!${dialog}`, "comparison dialog from the right pane");
        assert.ok((await text("[data-testid=comparison-source]")).includes("Source · Right pane"));
        await ui.click(button("Close", dialog));
        await ui.ensureVisible();
        await ui.wait(`!${dialog}`, "closed with the Close button");
        await ui.wait(`${grid("right")}.contains(document.activeElement)`, "focus returns to the right pane");
        assert.equal(await ui.read<string>(`JSON.stringify({names:${names},selected:${selected}})`), before);
      },
    ],
    [
      "compare folders: copy selected rows, confirm, and report a partial copy",
      async (ui) => {
        const base = join(root, "compare-copy");
        const src = join(base, "src");
        const dest = join(base, "dest");
        await mkdir(join(src, "sub"), { recursive: true });
        await mkdir(join(src, "empty"), { recursive: true });
        await mkdir(dest, { recursive: true });
        await writeFile(join(src, "new.txt"), "new");
        await writeFile(join(src, "sub", "inner.txt"), "left out");
        await writeFile(join(src, "changed.txt"), "source side");
        await writeFile(join(dest, "changed.txt"), "old");
        await writeFile(join(dest, "dest-only.txt"), "keep me");
        await writeFile(join(src, "raced.txt"), "from the source");
        const dialog = "document.querySelector('[data-testid=comparison-dialog]')";
        const inDialog = (sel: string): string => `${dialog}?.querySelector(${JSON.stringify(sel)})`;
        const status = inDialog("[data-testid=comparison-status]");
        const cmpRow = (path: string): string =>
          `[...${dialog}.querySelectorAll('[data-testid=comparison-rows] [role=row]')].find(r=>r.querySelector('[title]')?.title===${JSON.stringify(path)})`;
        const checkbox = (path: string): string => `${cmpRow(path)}.querySelector('[role=checkbox]')`;
        const outcome = "document.querySelector('[data-testid=comparison-job-outcome]')";
        const open = async (): Promise<void> => {
          await chooseFromNativeMenu(ui, grid(), "Compare Folders…", "right-click");
          await ui.wait(`!!${dialog}`, "comparison dialog");
          await ui.wait(`(${status})?.innerText.startsWith('Comparison complete')`, "comparison complete", 30000);
        };

        await openSecondLocalPane(ui);
        await ui.go(dest, "right");
        await ui.go(src);
        await open();

        // Opt into the changed file and out of one file inside a new folder; leave raced.txt for later.
        await ui.click(checkbox("changed.txt"));
        await ui.wait(`${cmpRow("changed.txt")}.getAttribute('aria-selected')==='true'`, "changed row selected");
        await ui.click(checkbox("sub/inner.txt"));
        await ui.wait(`${cmpRow("sub/inner.txt")}.getAttribute('aria-selected')==='false'`, "inner file deselected");
        await ui.click(checkbox("raced.txt"));
        await ui.wait(`${cmpRow("raced.txt")}.getAttribute('aria-selected')==='false'`, "raced file deselected");

        // Copy Selected shows the summary before anything is written.
        await ui.click(inDialog("[data-testid=comparison-execute]"));
        await ui.wait(`!!${inDialog("[data-testid=comparison-confirm]")}`, "confirmation");
        const summary = await ui.read<string>(`${inDialog("[data-testid=comparison-confirm-summary]")}.innerText`);
        for (const line of ["1 file created", "1 file replaced", "2 folders created", "14 bytes in total"]) {
          assert.ok(summary.includes(line), `${line} in ${summary}`);
        }
        assert.deepEqual((await readdir(dest)).sort(), ["changed.txt", "dest-only.txt"], "nothing written before confirming");

        // Confirming hands the copy to the Transfers panel and closes the dialog.
        await ui.click(inDialog("[data-testid=comparison-confirm-copy]"));
        await ui.wait(`!${dialog}`, "dialog closes after confirming");
        await until(
          async () => (await readdir(dest)).includes("new.txt") && (await readdir(dest)).includes("empty"),
          "copy finished",
          15000,
        );
        await until(async () => (await readFile(join(dest, "changed.txt"), "utf8")) === "source side", "replaced", 15000);
        assert.deepEqual((await readdir(dest, { recursive: true })).map(String).sort(), [
          "changed.txt",
          "dest-only.txt",
          "empty",
          "new.txt",
          "sub",
        ]);
        assert.equal(await readFile(join(dest, "dest-only.txt"), "utf8"), "keep me");

        // A destination file that appears after the preview stops that file and says the folders still differ.
        await open();
        await ui.wait(`${cmpRow("raced.txt")}.getAttribute('aria-selected')==='true'`, "raced file selected");
        await ui.click(inDialog("[data-testid=comparison-execute]"));
        await ui.wait(`!!${inDialog("[data-testid=comparison-confirm]")}`, "confirmation");
        await writeFile(join(dest, "raced.txt"), "someone else's");
        await ui.click(inDialog("[data-testid=comparison-confirm-copy]"));
        await ui.wait(`!${dialog}`, "dialog closes after confirming");
        await ui.wait(`!!${outcome}`, "partial copy reported", 15000);
        const report = await ui.read<string>(`${outcome}.innerText`);
        assert.ok(report.includes("raced.txt") && report.includes("has changed since the comparison"), report);
        assert.ok(report.includes("still differ") && !/in sync/i.test(report), report);
        assert.equal(await readFile(join(dest, "raced.txt"), "utf8"), "someone else's", "the new file is kept");

        // Compare Again reopens the review for the same folders.
        await ui.click(button("Compare Again", outcome));
        await ui.wait(`!!${dialog}`, "comparison reopened");
        await ui.wait(`(${status})?.innerText.startsWith('Comparison complete')`, "comparison complete again", 30000);
        await ui.click(button("Close", dialog));
        await ui.ensureVisible();
        await ui.wait(`!${dialog}`, "closed");
      },
    ],
    [
      "compare folders: an empty source-only folder, a permission failure, then Compare Again finishes the copy",
      async (ui) => {
        const base = join(root, "compare-partial");
        const src = join(base, "src");
        const dest = join(base, "dest");
        const locked = join(dest, "locked");
        await mkdir(join(src, "locked"), { recursive: true });
        await mkdir(join(src, "only", "empty"), { recursive: true });
        await mkdir(locked, { recursive: true });
        await writeFile(join(src, "ok.txt"), "copied first time");
        await writeFile(join(src, "locked", "inner.txt"), "blocked at first");
        await chmod(locked, 0o555);
        try {
          await openSecondLocalPane(ui);
          await ui.go(dest, "right");
          await ui.go(src);
          await openComparison(ui);

          // Every source-only row is selected by default, the empty folders included.
          for (const path of ["ok.txt", "locked/inner.txt", "only", "only/empty"])
            assert.deepEqual(await comparisonRow(ui, path), { action: "copy", selected: true }, path);
          await copyComparison(ui);

          // The read-only folder stops one file; everything else lands.
          await ui.wait(`!!(${comparison.outcome})?.innerText.includes("locked/inner.txt")`, "partial copy reported", 20000);
          const report = await ui.read<string>(`(${comparison.outcome}).innerText`);
          assert.ok(report.includes("locked/inner.txt") && report.includes("1 file not copied"), report);
          assert.deepEqual((await readdir(dest, { recursive: true })).map(String).sort(), [
            "locked",
            "ok.txt",
            "only",
            join("only", "empty"),
          ]);
          assert.equal(await readFile(join(dest, "ok.txt"), "utf8"), "copied first time");

          // Fix the folder; Compare Again shows only the file that is still missing.
          await chmod(locked, 0o755);
          await ui.click(button("Compare Again", comparison.outcome));
          await ui.wait(`!!${comparison.dialog}`, "comparison reopened");
          await ui.wait(
            `(${comparison.inDialog("[data-testid=comparison-status]")})?.innerText.startsWith('Comparison complete')`,
            "comparison complete again",
            30000,
          );
          assert.deepEqual(await comparisonRow(ui, "locked/inner.txt"), { action: "copy", selected: true });
          for (const path of ["ok.txt", "only/empty"])
            assert.equal((await comparisonRow(ui, path))?.action, "none", `${path} matches now`);
          await copyComparison(ui);
          await until(async () => (await readdir(locked)).includes("inner.txt"), "the second copy finishes", 15000);
          assert.equal(await readFile(join(locked, "inner.txt"), "utf8"), "blocked at first");
        } finally {
          await chmod(locked, 0o755);
        }
      },
    ],
    [
      "transfer recovery: quit and forced kill keep a local copy that resumes after relaunch with the same profile",
      async (ui) => {
        for (const how of ["quit", "kill"] as const) {
          const dir = join(root, `recovery-${how}`);
          const source = join(dir, "source");
          const dest = join(dir, "dest");
          await mkdir(source, { recursive: true });
          await mkdir(join(dest, "other"), { recursive: true });
          await writeFile(join(source, "one.txt"), randomBytes(4096));
          await sparseFile(join(source, "big.bin"), LARGE_LOCAL_BYTES, randomBytes(1024 * 1024));
          // Partial files the job doesn't own, in the destination and a sibling folder.
          await writeFile(join(dest, UNRELATED_PART), "not ours");
          await writeFile(join(dest, "other", UNRELATED_PART), "not ours either");
          const unrelated = [UNRELATED_PART, join("other", UNRELATED_PART)].sort();

          // The speed limit paces only server sides, so pause the local copy mid-file
          // (as the quit case does) to keep it unfinished when Crane goes away.
          const request = {
            from: { kind: "local" },
            to: { kind: "local" },
            sourceBase: source,
            destDir: dest,
            names: ["one.txt", "big.bin"],
          };
          const enqueued = await ui.call("Runtime.evaluate", {
            expression: `window.crane.transfer.enqueue(${JSON.stringify(request)})`,
            awaitPromise: true,
            returnByValue: true,
          });
          const id = enqueued.result?.value;
          assert.equal(typeof id, "string", "transfer enqueued");
          await until(
            async () =>
              (await readdir(dest)).includes("one.txt") && (await partFiles(dest)).some((p) => !unrelated.includes(p)),
            "one.txt copied and big.bin staging",
            20000,
            true,
            5,
          );
          await ui.call("Runtime.evaluate", {
            expression: `window.crane.transfer.pause(${JSON.stringify(id)})`,
            awaitPromise: true,
          });
          const state = await ui.call("Runtime.evaluate", {
            expression: `window.crane.transfer.snapshots().then(jobs=>jobs.find(j=>j.id===${JSON.stringify(id)})?.state)`,
            awaitPromise: true,
            returnByValue: true,
          });
          assert.ok(!["completed", "failed", "canceled"].includes(String(state.result?.value)), "the copy is unfinished");
          await interruptCrane(ui, how);

          const parts = await partFiles(dest);
          const stale = parts.filter((p) => !unrelated.includes(p));
          if (how === "quit") assert.deepEqual(parts, unrelated, "quitting removes only the job's own partial file");
          else assert.equal(stale.length, 1, `the forced kill left the job's partial file (${parts})`);

          await ui.start();
          await reviewAndResumeInterrupted(ui, { title: "one.txt and 1 more", files: 2, staleParts: stale.length });

          for (const name of ["one.txt", "big.bin"])
            assert.equal(await sha256(join(dest, name)), await sha256(join(source, name)), `${name} matches`);
          assert.deepEqual(await partFiles(dest), unrelated, "only partial files the job doesn't own remain");
          assert.deepEqual((await readdir(dest)).sort(), [UNRELATED_PART, "big.bin", "one.txt", "other"].sort());
          assert.deepEqual(await partFiles(source), [], "the source has no partial files");
        }
      },
    ],
  ];
}

async function pausedLocalCopy(ui: ElectronUI, dir: string): Promise<{ id: string; dest: string }> {
  const source = join(dir, "source");
  const dest = join(dir, "dest");
  await mkdir(source, { recursive: true });
  await mkdir(dest, { recursive: true });
  // The speed limit paces only server sides, so a local copy runs at disk speed.
  // A large sparse source keeps it in flight long enough to see its `.crane-part`
  // and pause it; the throttle below only keeps the panel's gauge state as before.
  const currentPrefs = (
    await ui.call("Runtime.evaluate", {
      expression: "window.crane.prefs.get()",
      awaitPromise: true,
      returnByValue: true,
    })
  ).result?.value as { speedLimitEnabled?: boolean; speedLimitMBps?: number } | undefined;
  const throttledHere = !currentPrefs?.speedLimitEnabled;
  if (throttledHere) {
    await ui.call("Runtime.evaluate", {
      expression: "window.crane.prefs.set({ speedLimitEnabled: true, speedLimitMBps: 1 })",
      awaitPromise: true,
    });
  }
  try {
    await sparseFile(join(source, "big.bin"), LARGE_LOCAL_BYTES);
    const request = {
      from: { kind: "local" },
      to: { kind: "local" },
      sourceBase: source,
      destDir: dest,
      names: ["big.bin"],
    };
    const enqueued = await ui.call("Runtime.evaluate", {
      expression: `window.crane.transfer.enqueue(${JSON.stringify(request)})`,
      awaitPromise: true,
      returnByValue: true,
    });
    const id = enqueued.result?.value;
    if (typeof id !== "string") throw new Error("transfer job id missing");
    await until(
      async () => (await readdir(dest)).some((name) => name.endsWith(".crane-part")),
      "staged .crane-part before pausing",
      20000,
      true,
      5,
    );
    await ui.call("Runtime.evaluate", {
      expression: `window.crane.transfer.pause(${JSON.stringify(id)})`,
      awaitPromise: true,
    });
    await until(async () => {
      const snapshots = await ui.call("Runtime.evaluate", {
        expression: "window.crane.transfer.snapshots()",
        awaitPromise: true,
        returnByValue: true,
      });
      const jobs = snapshots.result?.value as Array<{ id: string; state: string }> | undefined;
      return !!jobs?.some((job) => job.id === id && !["completed", "failed", "canceled"].includes(job.state));
    }, "paused local copy");
    return { id, dest };
  } finally {
    if (throttledHere) {
      await ui
        .call("Runtime.evaluate", {
          expression: `window.crane.prefs.set({ speedLimitEnabled: false, speedLimitMBps: ${JSON.stringify(currentPrefs?.speedLimitMBps ?? 12.5)} })`,
          awaitPromise: true,
        })
        .catch(() => undefined);
    }
  }
}

/** A `.crane-part` name no transfer job owns; recovery must never remove it. */
export const UNRELATED_PART = ".crane-00000000-0000-4000-8000-000000000000.crane-part";

/** Every `.crane-part` file under `dir`, as paths relative to it. */
export async function partFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && e.name.endsWith(".crane-part"))
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
    .sort();
}

export async function sha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * Size of the source file for local copies that must still be running when the
 * test pauses them. Local copies are never rate limited, so the file must be big
 * enough that disk speed alone keeps the `.crane-part` visible for a while.
 */
const LARGE_LOCAL_BYTES = 1024 * 1024 * 1024;

/** Creates a sparse file of `bytes` that costs no disk space until copied, optionally starting with `head`. */
async function sparseFile(path: string, bytes: number, head?: Buffer): Promise<void> {
  const file = await open(path, "w");
  try {
    if (head) await file.write(head, 0, head.length, 0);
    await file.truncate(bytes);
  } finally {
    await file.close();
  }
}

/**
 * Ends this harness's Crane mid-transfer, either through ⌘Q and the quit prompt
 * (the job is kept for next launch) or by force-killing its own process.
 */
export async function interruptCrane(ui: ElectronUI, how: "quit" | "kill"): Promise<void> {
  if (how === "kill") {
    await ui.kill();
    assert.equal(ui.child?.signalCode, "SIGKILL", "Crane was force-killed");
    return;
  }
  await ui.nativeAsync('keystroke "q" using command down');
  await ui.wait("document.body.innerText.includes('Quit Crane?')", "quit confirmation");
  await ui.wait("document.body.innerText.includes('keeps it for next launch')", "quit keeps the transfer");
  await ui.button("Quit", "document.querySelector('[role=dialog]')");
  await until(async () => ui.child?.exitCode !== null, "Crane quit", 15000);
  assert.equal(ui.child?.exitCode, 0, "Crane quit cleanly");
}

/**
 * Relaunched with the same profile: reviews the one interrupted transfer through
 * its row and dialog, checks the summary, resumes it and waits for it to finish.
 */
export async function reviewAndResumeInterrupted(
  ui: ElectronUI,
  expected: { title: string; files: number; staleParts: number },
): Promise<void> {
  const section = "document.querySelector('[data-interrupted-transfers]')";
  await ui.wait(`${section}?.querySelectorAll('[data-interrupted-row]').length===1`, "one interrupted transfer listed", 20000);
  assert.ok(
    (await ui.read<string>(`${section}.innerText`)).includes(expected.title),
    `interrupted row names ${expected.title}`,
  );
  await ui.button("Review", section);
  await ui.wait("!!document.querySelector('[data-recovery-total=\"kept\"]')", "recovery review summary", 60000);
  const dialog = await ui.read<{ title: string; text: string; kept: string; copy: string; decide: string }>(
    `(()=>{const d=document.querySelector('[role=dialog]');const t=k=>d.querySelector('[data-recovery-total="'+k+'"]').innerText.trim();return {title:d.querySelector('h2')?.innerText.trim(),text:d.innerText,kept:t('kept'),copy:t('copy'),decide:t('decide')}})()`,
  );
  assert.equal(dialog.title, `Resume “${expected.title}”`);
  const kept = Number(dialog.kept.split(" ")[0]);
  const copy = Number(dialog.copy.split(" ")[0]);
  assert.ok(copy >= 1, `the unfinished file is copied again (${dialog.copy})`);
  assert.equal(kept + copy, expected.files, `every file is kept or copied (${dialog.kept} / ${dialog.copy})`);
  assert.equal(dialog.decide, "0", "no conflicts to decide");
  if (expected.staleParts > 0)
    assert.ok(
      dialog.text.includes(`Resuming first removes ${expected.staleParts} partial`),
      "the review lists the interrupted run's partial files",
    );
  else assert.ok(!dialog.text.includes("Resuming first removes"), "a clean quit leaves no partial files to remove");
  await ui.button("Resume", "document.querySelector('[role=dialog]')");
  await ui.wait(`!document.querySelector('[role=dialog]') && !(${section})`, "resumed and no longer interrupted", 30000);
  await until(
    async () => {
      const result = await ui.call("Runtime.evaluate", {
        expression: "window.crane.transfer.snapshots().then(jobs=>jobs.map(j=>j.state))",
        awaitPromise: true,
        returnByValue: true,
      });
      const states = result.result?.value as string[] | undefined;
      if (states?.some((s) => s === "failed" || s === "canceled")) throw new Error(`resumed job ended ${states}`);
      return !!states?.length && states.every((s) => s === "completed");
    },
    "resumed transfer completed",
    120000,
  );
}

async function waitForWindowClose(ui: ElectronUI): Promise<void> {
  await until(async () => ui.socket?.readyState !== WebSocket.OPEN, "window closed", 15000);
}

export function settingsCases(root: string): Case[] {
  return [
    [
      "native Settings & keybindings: persistence, recorder, conflict, live reload, reset all",
      async (ui) => {
        const dir = join(root, "sizes");
        const kbDir = join(root, "keybindings");
        const file = join(ui.profile, "keybindings.json");
        await mkdir(join(dir, "nested", "empty"), { recursive: true });
        await mkdir(kbDir);
        await writeFile(join(dir, "nested", "a.txt"), "123456");
        await writeFile(join(dir, "nested", "empty", "b.txt"), "12345678");
        await writeFile(join(dir, ".hidden"), "hidden");
        await ui.go(kbDir);
        await ui.settings();
        for (const id of ["pref-show-hidden", "pref-folder-sizes", "pref-remote-folder-sizes"]) {
          await ui.click(`document.querySelector('label[for="${id}"]')`);
          await ui.wait(
            `(document.getElementById('${id}').checked===true || document.getElementById('${id}').getAttribute('aria-checked')==='true')`,
          );
        }
        await ui.button("Transfers");
        await ui.click(`document.querySelector('label[for="pref-verify-copied-files"]')`);
        await ui.wait(
          "document.getElementById('pref-verify-copied-files').checked===true || document.getElementById('pref-verify-copied-files').getAttribute('aria-checked')==='true'",
        );
        await ui.button("Appearance");
        await ui.click("[...document.querySelectorAll('#pref-appearance [role=radio]')].find(e=>e.innerText.trim()==='Dark')");
        await ui.click(
          "[...document.querySelectorAll('#pref-row-density [role=radio]')].find(e=>e.innerText.trim()==='Comfortable')",
        );

        await ui.button("Keybindings");
        await ui.wait(`!!(${button("Shortcut ⇧ ⌘ N for New Folder, press to change")})`, "New Folder default binding listed");
        await ui.fill(`document.querySelector('input[aria-label="Search keybindings"]')`, "⇧⌘K");
        await ui.wait(`!!(${button("Shortcut ⇧ ⌘ K for Open New Local Pane, press to change")})`, "Settings search finds ⇧⌘K");
        await ui.fill(`document.querySelector('input[aria-label="Search keybindings"]')`, "");
        await ui.wait(`!!(${button("Shortcut ⇧ ⌘ N for New Folder, press to change")})`, "search cleared");

        await ui.button("Shortcut ⇧ ⌘ N for New Folder, press to change");
        await ui.key("n", 2);
        await ui.wait(`!!(${button("Shortcut ⌃ N for New Folder, press to change")})`, "New Folder rebound to ⌃N");
        assert.equal(await readFile(file, "utf8"), '{\n  "files.newFolder": "ctrl+n"\n}\n');

        await ui.button("More options for ⌃ N in New Folder");
        await ui.click("[...document.querySelectorAll('[role=menuitem]')].find(e=>e.innerText.trim()==='Unassign')");
        await ui.wait(`!!(${button("Assign shortcut for New Folder")})`, "New Folder unassigned");
        assert.equal(await readFile(file, "utf8"), '{\n  "files.newFolder": null\n}\n');
        await ui.button("Assign shortcut for New Folder");
        await ui.key("n", 2);
        await ui.wait(`!!(${button("Shortcut ⌃ N for New Folder, press to change")})`, "New Folder recorded again");

        await ui.button("Shortcut ⌃ N for New Folder, press to change");
        await ui.key("i", 4);
        await ui.wait("document.body.innerText.includes('⌘I is already used by Toggle Inspector')", "conflict message");
        assert.equal(await readFile(file, "utf8"), '{\n  "files.newFolder": "ctrl+n"\n}\n');
        await ui.key("Escape");
        await ui.wait("!document.body.innerText.includes('already used by')", "conflict recorder cancelled");
        await ui.key("Escape");
        await ui.wait("!document.querySelector('[role=dialog]')", "Settings closed");

        await ui.click(grid());
        await ui.key("n", 2);
        await until(async () => (await readdir(kbDir)).includes("untitled folder"), "⌃N created a folder on disk");
        await ui.key("Escape");
        const before = (await readdir(kbDir)).sort();
        await ui.key("n", 12);
        await delay(150);
        assert.deepEqual((await readdir(kbDir)).sort(), before);

        // One shared restart verifies both Settings and custom keybindings persistence.
        await ui.close();
        await ui.start();
        await ui.settings();
        for (const id of ["pref-show-hidden", "pref-folder-sizes", "pref-remote-folder-sizes"])
          assert.equal(
            await ui.read(
              `document.getElementById('${id}').checked===true || document.getElementById('${id}').getAttribute('aria-checked')==='true'`,
            ),
            true,
          );
        await ui.button("Transfers");
        assert.equal(
          await ui.read(
            "document.getElementById('pref-verify-copied-files').checked===true || document.getElementById('pref-verify-copied-files').getAttribute('aria-checked')==='true'",
          ),
          true,
        );
        await ui.button("Appearance");
        assert.equal(
          await ui.read<string>("document.querySelector('#pref-appearance [role=radio][aria-checked=true]')?.innerText.trim()"),
          "Dark",
        );
        assert.equal(
          await ui.read<string>(
            "document.querySelector('#pref-row-density [role=radio][aria-checked=true]')?.innerText.trim()",
          ),
          "Comfortable",
        );

        await ui.button("Keybindings");
        await ui.wait(`!!(${button("Shortcut ⌃ N for New Folder, press to change")})`, "⌃N persisted across restart");
        await writeFile(file, '{ "files.newFolder": "cmd+shift+n" }\n');
        await ui.wait(`!!(${button("Shortcut ⇧ ⌘ N for New Folder, press to change")})`, "external edit reloaded live");

        await ui.button("Reset All to Defaults…");
        await ui.wait("document.body.innerText.includes('Reset all keybindings to defaults?')", "reset all confirmation");
        await ui.button("Reset");
        await until(
          async () => (await readFile(file, "utf8").catch(() => "")) === "{}\n",
          "reset all wrote an empty overrides file",
        );
        await ui.wait(`!document.querySelector('[title="Modified"]')`, "reset all cleared modified markers");
        assert.equal(await readFile(file, "utf8"), "{}\n");
        await rm(file, { force: true });

        await ui.key("Escape");
        await ui.go(dir);
        await ui.wait(`!!(${row(".hidden")})`);
        await ui.select("nested");
        await ui.key("i", 4);
        await ui.wait(
          "document.querySelector('[aria-label=\"Close inspector\"]').closest('aside').innerText.includes('14 bytes')",
          "14 recursive content bytes",
        );
        await ui.button("Close inspector");
        assert.ok(await ui.read(`!!(${button("Get Info (⌘I)")})`));
      },
    ],
    [
      "settings: liquid glass mapping and slider controls",
      async (ui) => {
        type GlassState = {
          name: string;
          strength?: number;
          color?: number;
          enabled?: boolean;
          rt?: boolean;
          inactive?: boolean;
        };
        const states: GlassState[] = [
          { name: "default", strength: 50, color: 0 },
          { name: "high", strength: 100, color: 100 },
          { name: "off", enabled: false },
          { name: "reduce-transparency", rt: true },
          { name: "inactive", inactive: true },
        ];
        const sameColor = (a: string, b: string): boolean => {
          const parse = (color: string): number[] | null => {
            const match = color.match(/^rgba?\(([^)]+)\)$/);
            if (!match) return null;
            const values = match[1]
              .split(/[,\s/]+/)
              .filter(Boolean)
              .map(Number);
            if (values.length < 3 || values.length > 4 || values.some(Number.isNaN)) return null;
            return [values[0], values[1], values[2], values[3] ?? 1];
          };
          const channelA = parse(a);
          const channelB = parse(b);
          if (!channelA || !channelB) return a === b;
          if (channelA[3] === 0 && channelB[3] === 0) return true;
          return channelA.every((value, index) => value === channelB[index]);
        };
        const original = (
          await ui.call("Runtime.evaluate", {
            expression: "window.crane.prefs.get()",
            awaitPromise: true,
            returnByValue: true,
          })
        ).result?.value as { appearance: string; glassEnabled: boolean; glassStrength: number; glassColor: number } | undefined;
        const setPrefs = async (patch: Record<string, unknown>): Promise<void> => {
          await ui.call("Runtime.evaluate", {
            expression: `window.crane.prefs.set(${JSON.stringify(patch)})`,
            awaitPromise: true,
          });
          await rafSettle(ui);
        };
        const setRT = async (on: boolean): Promise<void> => {
          await ui.call("Emulation.setEmulatedMedia", {
            features: on ? [{ name: "prefers-reduced-transparency", value: "reduce" }] : [],
          });
          await ui.wait(
            `matchMedia('(prefers-reduced-transparency: reduce)').matches===${on}`,
            `reduced transparency ${on ? "on" : "off"}`,
          );
          await rafSettle(ui);
        };
        try {
          if (await ui.read("document.querySelectorAll('[role=dialog]').length")) {
            await ui.key("Escape");
            await ui.wait("!document.querySelector('[role=dialog]')", "prior settings closed");
          }
          await setPrefs({ appearance: "dark", glassEnabled: true, glassStrength: 50, glassColor: 0 });
          await ui.button("Settings");
          await ui.wait("!!document.querySelector('[role=dialog]')", "settings open");
          await ui.button("Appearance");
          await ui.wait("!!document.querySelector('.glass-preview-plate')", "glass preview");
          for (const theme of ["dark", "light"] as const) {
            await setPrefs({ appearance: theme });
            await ui.wait(`document.documentElement.classList.contains('dark')===${theme === "dark"}`, `${theme} appearance`);
            for (const state of states) {
              const opaque = state.enabled === false || state.rt === true;
              const material = (state.color ?? 0) > 0 ? "menu" : "sidebar";
              await setPrefs({
                glassEnabled: state.enabled ?? true,
                glassStrength: state.strength ?? 50,
                glassColor: state.color ?? 0,
              });
              await setRT(state.rt === true);
              if (state.inactive) await ui.read("document.documentElement.setAttribute('data-window-inactive','')");
              else await ui.read("document.documentElement.removeAttribute('data-window-inactive')");
              await ui.wait(
                `document.documentElement.dataset.glass===${JSON.stringify(opaque ? "off" : "on")} && ` +
                  `document.documentElement.hasAttribute('data-rt')===${state.rt === true} && ` +
                  `getComputedStyle(document.querySelector('.glass-preview-plate')).backgroundImage.includes(${JSON.stringify(`${theme}-${material}`)})`,
                `${theme}/${state.name} applied`,
              );
              const s = JSON.parse(
                await ui.read<string>(
                  `(()=>{const s=(el)=>getComputedStyle(el);const win=document.querySelector('.crane-window');const side=document.querySelector('.crane-sidebar');const tint=document.querySelector('.glass-preview-tint');const pside=document.querySelector('.glass-preview-sidebar');return JSON.stringify({winTint:s(win).backgroundColor,previewTint:s(tint).backgroundColor,winSidebar:s(side).backgroundColor,previewSidebar:s(pside).backgroundColor})})()`,
                ),
              ) as { winTint: string; previewTint: string; winSidebar: string; previewSidebar: string };
              assert.ok(sameColor(s.previewTint, s.winTint), `${theme}/${state.name} chrome tint`);
              assert.ok(sameColor(s.previewSidebar, s.winSidebar), `${theme}/${state.name} sidebar tint`);
            }
          }
          await ui.read("document.documentElement.removeAttribute('data-window-inactive')");
          await setRT(false);
          await setPrefs({ appearance: "dark", glassEnabled: true, glassStrength: 50, glassColor: 0 });
          const color = "pref-liquid-glass-color";
          await ui.read(`document.getElementById('${color}')?.focus();true`);
          await ui.key("End");
          await until(
            async () =>
              Number(await ui.read<string>(`document.getElementById('${color}').getAttribute('aria-valuenow')`)) === 100,
            "slider End -> 100",
          );
          await ui.key("Home");
          await until(
            async () =>
              Number(await ui.read<string>(`document.getElementById('${color}').getAttribute('aria-valuenow')`)) === 0,
            "slider Home -> 0",
          );
          await ui.key("ArrowRight");
          await until(
            async () =>
              Number(await ui.read<string>(`document.getElementById('${color}').getAttribute('aria-valuenow')`)) === 5,
            "slider ArrowRight -> 5",
          );
        } finally {
          await ui.read("document.documentElement.removeAttribute('data-window-inactive')");
          await setRT(false);
          if (original) await setPrefs(original);
          if (await ui.read("document.querySelectorAll('[role=dialog]').length")) {
            await ui.key("Escape");
            await ui.wait("!document.querySelector('[role=dialog]')", "settings closed after glass check");
          }
        }
      },
    ],
    [
      "settings: staged escape and about search",
      async (ui) => {
        try {
          if (await ui.read("document.querySelectorAll('[role=dialog]').length")) {
            await ui.key("Escape");
            await ui.wait("!document.querySelector('[role=dialog]')", "prior settings closed");
          }
          await ui.button("Settings");
          await ui.wait("!!document.querySelector('[role=dialog]')", "settings open");

          await ui.button("Favorites");
          await ui.button("Add Favorite…", "document.querySelector('[role=dialog]')");
          await ui.wait("document.body.innerText.includes('Add Favorite')", "nested favorite dialog");
          await ui.wait(
            "(()=>{const ds=[...document.querySelectorAll('[role=dialog]')];return ds.length===2 && document.activeElement?.closest('[role=dialog]')===ds[ds.length-1]})()",
            "nested favorite dialog has focus",
          );
          await ui.ensureVisible();
          await ui.read(
            "(()=>{const raf=window.requestAnimationFrame,cancel=window.cancelAnimationFrame,pending=new Map();window.requestAnimationFrame=(cb)=>{const handle={cancelled:false,timerId:null,cb};const frameId=raf((now)=>{if(handle.cancelled){pending.delete(frameId);return}handle.timerId=setTimeout(()=>{pending.delete(frameId);cb(now)},100)});pending.set(frameId,handle);return frameId};window.cancelAnimationFrame=(id)=>{const handle=pending.get(id);if(handle){pending.delete(id);handle.cancelled=true;if(handle.timerId!==null)clearTimeout(handle.timerId);else cancel(id)}else cancel(id)};window.__craneRafDelay=()=>{window.requestAnimationFrame=raf;window.cancelAnimationFrame=cancel;for(const [frameId,handle] of pending){if(handle.cancelled)continue;handle.cancelled=true;if(handle.timerId!==null)clearTimeout(handle.timerId);else cancel(frameId);handle.cb(performance.now())}pending.clear()}})()",
          );
          try {
            await ui.key("Escape");
            await ui.wait(
              "[...document.querySelectorAll('[role=dialog]')].filter((d)=>!d.hasAttribute('data-closed')).length===1",
              "nested dialog closed first",
            );
            await ui.wait(
              "document.activeElement===document.querySelector('[role=dialog] input[aria-label=\"Search settings\"]')",
              "focus returns to Search settings after the nested dialog",
              2000,
            );
          } finally {
            try {
              await ui.read("(()=>{window.__craneRafDelay?.();delete window.__craneRafDelay;return true})()");
            } catch {
              // Nothing left to restore if the app already died on a failure.
            }
          }

          await ui.fill(`document.querySelector('input[aria-label="Search settings"]')`, "about");
          await ui.wait(
            `[...document.querySelectorAll('[role=dialog] button')].filter((b)=>b.getAttribute('aria-label')==='About Crane'||b.innerText.trim()==='About Crane').length===1`,
            "about search result",
          );
          await ui.key("Enter");
          await ui.wait("document.querySelector('[role=dialog]').innerText.includes('GitHub Repository')", "about page opened");

          await ui.fill(`document.querySelector('input[aria-label="Search settings"]')`, "tra");
          await ui.wait("!!document.getElementById('settings-search-result-transfers')", "settings search result");
          await ui.click("document.querySelector('[role=dialog] h2')");
          await ui.key("Escape");
          await ui.wait(
            `document.querySelector('input[aria-label="Search settings"]').value==="" && document.querySelectorAll('[role=dialog]').length===1`,
            "first Escape clears search",
          );
          await ui.key("Escape");
          await ui.wait(
            "[...document.querySelectorAll('[role=dialog]')].every((d)=>d.hasAttribute('data-closed'))",
            "settings closed after search cleared",
          );
          await ui.ensureVisible();
          await ui.wait("!document.querySelector('[role=dialog]')", "settings closed after search cleared");
        } finally {
          if (await ui.read("document.querySelectorAll('[role=dialog]').length")) {
            await ui.key("Escape");
          }
        }
      },
    ],
    [
      "close window: paused copy confirms, Escape keeps it, Close cleans partials",
      async (ui) => {
        const { id, dest } = await pausedLocalCopy(ui, join(root, "close-paused"));
        assert.ok(
          (await readdir(dest)).some((name) => name.endsWith(".crane-part")),
          "a staged .crane-part exists before Close",
        );
        await ui.nativeAsync('keystroke "w" using command down');
        await ui.wait("document.body.innerText.includes('Close the window?')", "close confirmation");
        await ui.wait("document.body.innerText.includes('1\u00A0transfer is in progress')", "transfer close copy");
        assert.equal(
          await ui.read<boolean>(`document.activeElement?.innerText.trim() === "Cancel"`),
          true,
          "Cancel is focused",
        );
        await ui.key("Escape");
        await ui.wait("!document.querySelector('[role=dialog]')", "close prompt canceled");
        assert.equal(ui.child?.exitCode, null, "window stays open after Escape");
        const afterEscape = await ui.call("Runtime.evaluate", {
          expression: "window.crane.transfer.snapshots()",
          awaitPromise: true,
          returnByValue: true,
        });
        const escapedJob = (afterEscape.result?.value as Array<{ id: string; state: string }>).find((job) => job.id === id);
        assert.ok(escapedJob && !["completed", "failed", "canceled"].includes(escapedJob.state), "job survives Escape");

        await ui.nativeAsync('keystroke "w" using command down');
        await ui.wait("document.body.innerText.includes('Close the window?')", "close confirmation again");
        await ui.button("Close", "document.querySelector('[role=dialog]')");
        await waitForWindowClose(ui);
        assert.equal(ui.child?.exitCode, null, "Crane stays in the Dock after Close");
        await until(
          async () => !(await readdir(dest)).some((name) => name.endsWith(".crane-part")),
          "partial transfer cleanup",
          15000,
        );
        assert.deepEqual(
          (await readdir(dest)).filter((name) => !name.endsWith(".crane-part")),
          [],
          "the cancelled job wrote no final file",
        );
        await ui.close();
        await ui.start();
      },
    ],
    [
      "quit: ⌘Q confirms, Escape cancels, Quit exits",
      async (ui) => {
        await pausedLocalCopy(ui, join(root, "quit-paused"));
        await ui.nativeAsync('keystroke "q" using command down');
        await ui.wait("document.body.innerText.includes('Quit Crane?')", "quit confirmation");
        await ui.wait("document.body.innerText.includes('1\u00A0transfer is in progress')", "quit transfer copy");
        await ui.key("Escape");
        await ui.wait("!document.querySelector('[role=dialog]')", "quit prompt canceled");
        assert.equal(ui.child?.exitCode, null, "Crane stays open after Escape");

        await ui.nativeAsync('keystroke "q" using command down');
        await ui.wait("document.body.innerText.includes('Quit Crane?')", "quit confirmation again");
        await ui.button("Quit", "document.querySelector('[role=dialog]')");
        await until(async () => ui.child?.exitCode !== null, "Crane quit", 15000);
      },
    ],
  ];
}
