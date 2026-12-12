import { type ElectronUI, button, delay, dialogInput, grid, pane, row, until } from "./electron";
import { cp, mkdir, readFile, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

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

/** Warp the real pointer onto a control so a native pop-up menu anchors there. */
async function warpTo(ui: ElectronUI, expression: string): Promise<void> {
  const point = await ui.read<{ x: number; y: number }>(
    `(()=>{const r=(${expression}).getBoundingClientRect();return {x:window.screenX+r.x+r.width/2,y:window.screenY+r.y+r.height/2}})()`,
  );
  execFileSync("swift", ["test-server/ui/warp-pointer.swift", String(point.x), String(point.y)], {
    stdio: "pipe",
    // The suite's first swift call pays a cold compiler start on CI; 10s was
    // not enough on a loaded runner, so allow the full compile here.
    timeout: 60000,
  });
}

/** Open a control's native menu (keyboard or right-click) and press one item. */
async function chooseFromNativeMenu(
  ui: ElectronUI,
  expression: string,
  item: string,
  via: "keyboard" | "right-click" = "keyboard",
): Promise<string> {
  await warpTo(ui, expression);
  if (via === "right-click") await ui.click(expression, 1, 0, "right");
  else await pressEnterOn(ui, expression);
  await delay(600);
  return execFileSync("swift", ["test-server/ui/pane-menu.swift", String(ui.child!.pid), item], {
    encoding: "utf8",
    timeout: 30000,
  });
}

async function movePointer(ui: ElectronUI, expression: string): Promise<void> {
  const point = await ui.read<{ x: number; y: number }>(
    `(()=>{const r=(${expression}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`,
  );
  await ui.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
}

async function openSecondLocalPane(ui: ElectronUI): Promise<void> {
  ui.native(twoLocalShortcut);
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
        await ui.select("file1.txt");
        assert.equal(await ui.read<number>(selected), 1);
        await ui.select("file10.txt", "left", 4);
        assert.equal(await ui.read<number>(selected), 2);
        await ui.select("file1.txt");
        await ui.select("file10.txt", "left", 8);
        assert.equal(await ui.read<number>(selected), 3);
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
        await ui.call("Emulation.setDeviceMetricsOverride", { width: 820, height: 760, deviceScaleFactor: 1, mobile: false });
        await ui.wait(`${pane()}.querySelector('[role=gridcell]').getBoundingClientRect().width>80`, "visible narrow filename");
        await ui.button("Close inspector");
        await ui.call("Emulation.clearDeviceMetricsOverride");
      },
    ],
    [
      "10,000 files: bounded rows, real wheel scrolling and keyboard selection",
      async (ui) => {
        const large = join(root, "large");
        await mkdir(large);
        for (let start = 0; start < 10000; start += 100)
          await Promise.all(
            Array.from({ length: 100 }, (_, i) =>
              writeFile(join(large, `entry-${String(start + i).padStart(5, "0")}.txt`), ""),
            ),
          );
        await ui.go(large);
        await ui.wait(`${grid()}.getAttribute('aria-rowcount')==='10000'`);
        assert.ok((await ui.read<number>(`${pane()}.querySelectorAll('[role=row]').length`)) < 100);
        const rect = await ui.read<{ x: number; y: number }>(
          `(()=>{const r=${grid()}.getBoundingClientRect();return {x:r.x+30,y:r.y+30}})()`,
        );
        await ui.call("Input.dispatchMouseEvent", { type: "mouseWheel", ...rect, deltaX: 0, deltaY: 1000000 });
        await ui.wait(`!!(${row("entry-09999.txt")})`);
        await ui.select("entry-09999.txt");
        await ui.key("ArrowUp");
        await ui.wait(`(${row("entry-09998.txt")})?.getAttribute('aria-selected')==='true'`);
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
        await ui.read("(()=>{window.resizeTo(820,600);return true})()");
        await delay(400);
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
        await ui.read(`(()=>{window.resizeTo(${wideWidth},600);return true})()`);
        await delay(400);
        assert.equal(await ui.read<number>("window.innerWidth"), wideWidth, `window is ${wideWidth}px wide`);
        const wide = await crumbs();
        assert.ok(fits(wide), `${wideWidth}px breadcrumb fits`);
        assert.ok(hidden(wide.more) < hidden(narrow.more), `${wideWidth}px hides fewer folders than 820px`);
        assert.ok(labelFits(wide, parent), `${wideWidth}px parent label is readable`);
        assert.ok(labelFits(wide, current), `${wideWidth}px current label is readable`);
        assert.ok(ringFits(wide), `${wideWidth}px keeps the last crumb's focus-ring gutter`);

        await ui.read("(()=>{window.resizeTo(820,600);return true})()");
        await delay(400);
        assert.equal(await ui.read<number>("window.innerWidth"), 820, "window is 820px wide again");
        await ui.read(
          `(()=>{const nav=document.querySelector('[data-pane="left"] nav[aria-label=Path]');nav.parentElement.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));return true})()`,
        );
        await ui.wait(`!!document.querySelector('[data-pane="left"] input')`, "path editor");
        await ui.read(`(()=>{window.resizeTo(${wideWidth},600);return true})()`);
        await delay(300);
        await ui.key("Escape");
        await ui.wait(`!document.querySelector('[data-pane="left"] input')`, "escape closed the editor");
        assert.equal(await ui.read<number>("window.innerWidth"), wideWidth, `window is ${wideWidth}px after escape`);
        const afterEscapeWide = await crumbs();
        assert.ok(fits(afterEscapeWide), `breadcrumb refits at ${wideWidth} after escape`);
        assert.ok(ringFits(afterEscapeWide), `escape keeps the last crumb's focus-ring gutter at ${wideWidth}`);
        assert.equal(hidden(afterEscapeWide.more), hidden(wide.more), "escape observes the wide row");
        await ui.read("(()=>{window.resizeTo(820,600);return true})()");
        await delay(400);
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
        await ui.read(`(()=>{window.resizeTo(${wideWidth},600);return true})()`);
        await delay(300);
        await ui.read("(()=>{document.querySelector('[data-pane=\"left\"] input').form.requestSubmit();return true})()");
        await ui.wait(`!document.querySelector('[data-pane="left"] input')`, "same-path submit closed the editor");
        assert.equal(await ui.read<number>("window.innerWidth"), wideWidth, `window is ${wideWidth}px after submit`);
        const afterSubmitWide = await crumbs();
        assert.ok(fits(afterSubmitWide), `breadcrumb refits at ${wideWidth} after same-path submit`);
        assert.ok(ringFits(afterSubmitWide), `submit keeps the last crumb's focus-ring gutter at ${wideWidth}`);
        assert.equal(hidden(afterSubmitWide.more), hidden(wide.more), "submit observes the wide row");
        await ui.read("(()=>{window.resizeTo(820,600);return true})()");
        await delay(400);
        assert.equal(await ui.read<number>("window.innerWidth"), 820, "window is 820px after submit");
        const afterSubmit = await crumbs();
        assert.ok(fits(afterSubmit), "breadcrumb refits after same-path submit");
        assert.ok(ringFits(afterSubmit), "submit keeps the last crumb's focus-ring gutter at 820px");
        assert.equal(hidden(afterSubmit.more), hidden(narrow.more), "submit observes the resized row");
        assert.ok(labelFits(afterSubmit, parent) && labelFits(afterSubmit, current), "submit keeps labels readable");
      },
    ],
    [
      "breadcrumb threshold keeps focus rings inside the nav",
      async (ui) => {
        const segments = ["alpha-01", "beta-02", "gamma-03", "delta-04", "epsilon-05", "zeta-06"];
        const deep = join(root, "crumb-threshold", ...segments);
        await mkdir(deep, { recursive: true });
        await writeFile(join(deep, "file.txt"), "crumb");
        await ui.go(deep);

        const setWidth = async (width: number): Promise<void> => {
          await ui.call("Emulation.setDeviceMetricsOverride", {
            width,
            height: 800,
            deviceScaleFactor: 1,
            mobile: false,
          });
          await delay(350);
        };
        const measure = async (): Promise<{
          content: number;
          total: number;
          second: number;
          hidden: number;
          ringInNav: boolean;
        }> =>
          JSON.parse(
            await ui.read<string>(
              `(()=>{const nav=${pane()}.querySelector('nav[aria-label=Path]');const children=[...nav.children];const style=getComputedStyle(nav);const content=nav.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight);const total=children.reduce((n,c)=>n+c.getBoundingClientRect().width,0);const buttons=[...nav.querySelectorAll('button')];const last=buttons.at(-1);const navRect=nav.getBoundingClientRect();const lastRect=last?.getBoundingClientRect();const more=buttons.find(b=>b.getAttribute('aria-label')?.startsWith('Show '));return JSON.stringify({content,total,second:children[2]?.getBoundingClientRect().width??0,hidden:Number(more?.getAttribute('aria-label')?.match(/^Show (\\d+)/)?.[1]||0),ringInNav:!!lastRect&&lastRect.left-2>=navRect.left-0.5&&lastRect.right+2<=navRect.right+0.5&&lastRect.top-2>=navRect.top-0.5&&lastRect.bottom+2<=navRect.bottom+0.5})})()`,
            ),
          ) as {
            content: number;
            total: number;
            second: number;
            hidden: number;
            ringInNav: boolean;
          };

        try {
          for (const icons of [false, true]) {
            await ui.read(`window.crane.prefs.set({showFolderIconsInPath:${icons}})`);
            await until(
              async () =>
                (await ui.read<boolean>(`!!${pane()}.querySelector('nav[aria-label=Path] svg.lucide-chevron-right')`)) ===
                icons,
              `${icons ? "chevron" : "slash"} path separators`,
            );
            await setWidth(4000);
            const start = await measure();
            assert.equal(start.hidden, 0, "all crumbs fit at the calibration width");
            assert.ok(start.total < start.content, "calibration width leaves slack");
            const paneCount = await ui.read<number>(`document.querySelectorAll('[data-pane]').length`);
            const widthFactor = paneCount === 2 ? 2 : 1;
            // One pixel past the old 30px overflow width: a stale constant overruns the nav here.
            const targetContent = start.total - start.second + 31;
            let targetWidth = Math.round(4000 + widthFactor * (targetContent - start.content));
            await setWidth(targetWidth);
            let state = await measure();
            targetWidth = Math.round(targetWidth + widthFactor * (targetContent - state.content));
            await setWidth(targetWidth);
            state = await measure();
            console.log(`CALIBRATION ${icons ? "chevron" : "slash"} panes=${paneCount} start=${JSON.stringify(start)}`);
            console.log(`THRESHOLD ${icons ? "chevron" : "slash"} ${JSON.stringify(state)}`);
            assert.ok(state.content >= targetContent - 1.5 && state.content <= targetContent + 1.5, "threshold content width");
            assert.ok(state.ringInNav, `${icons ? "chevron" : "slash"} threshold keeps the ring inside the nav`);
          }
        } finally {
          await ui.call("Emulation.clearDeviceMetricsOverride");
          await ui.read("window.crane.prefs.set({showFolderIconsInPath:false})");
        }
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

        for (let i = 0; i < 60; i++) await writeFile(join(dir, `item-${String(i).padStart(2, "0")}.txt`), "x");
        await ui.button("Refresh");
        await ui.select("item-50.txt");
        await ui.call("Runtime.evaluate", { expression: `${grid()}.scrollTop = 0` });
        await delay(100);
        const scrollTop = await ui.read<number>(`${grid()}.scrollTop`);

        await writeFile(join(dir, "aaa-added.txt"), "x");
        await ui.wait(`${grid()}.getAttribute('aria-rowcount')==='63'`, "auto refresh picked up the new row", 3000);
        assert.equal(await ui.read<number>(`${grid()}.scrollTop`), scrollTop, "scroll position kept");

        // The selected row was scrolled out of view; bring it back and check
        // that the refresh above did not drop its selection.
        const point = await ui.read<{ x: number; y: number }>(
          `(()=>{const r=${grid()}.getBoundingClientRect();return {x:r.x+20,y:r.y+20}})()`,
        );
        await ui.call("Input.dispatchMouseEvent", { type: "mouseWheel", ...point, deltaX: 0, deltaY: 100000 });
        await until(async () => ui.read<boolean>(`!!(${row("item-50.txt")})`), "scroll to the selected row");
        assert.equal(
          await ui.read<boolean>(`(${row("item-50.txt")})?.getAttribute('aria-selected')==='true'`),
          true,
          "selection kept",
        );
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
        // A healthy request may use the checker's full 15 s timeout plus the
        // hold, so the settle wait allows both.
        await ui.wait(`['idle','available'].includes(${status})`, "first check settles", 18000);
        const settledAt = Date.now();
        assert.ok(
          settledAt - clickedAt >= 2000,
          `the checking look is held at least 2 s from the click, was ${settledAt - clickedAt} ms`,
        );

        // A found update leaves the button in the Download state, where a
        // second click would start a download; only recheck from idle.
        if ((await ui.read<string>(status)) === "idle") {
          const secondClick = Date.now();
          await ui.click(`document.querySelector('[data-update-status]')`);
          await ui.wait(`${status}==='checking'`, "second check starts", 2000);
          await ui.wait(`['idle','available'].includes(${status})`, "second check settles", 18000);
          const secondSettled = Date.now();
          assert.ok(
            secondSettled - secondClick >= 2000,
            `the recheck is held at least 2 s from the click, was ${secondSettled - secondClick} ms`,
          );
        }
      },
    ],
    [
      "local terminal opens in the pane folder, survives hiding and exits cleanly",
      async (ui) => {
        const dir = join(root, "terminal-dir");
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "marker.txt"), "still here");
        await ui.go(dir);
        await ui.button("Open Terminal", pane());
        await ui.wait(`!!${pane()}.querySelector('.xterm')`, "terminal surface");
        await ui.wait(`${pane()}.querySelector('.xterm-rows')?.innerText.trim().length>0`, "shell prompt", 20000);
        await ui.wait("document.activeElement?.classList.contains('xterm-helper-textarea')", "terminal focus");
        await ui.call("Input.insertText", { text: "pwd" });
        await ui.key("Enter");
        // pwd prints the shell's own spelling; /var and /tmp differ from the
        // node spelling, so accept either.
        const real = await realpath(dir);
        const pwdRows = `${pane()}.querySelector('.xterm-rows')?.innerText.replaceAll('\\n',' ')`;
        await ui.wait(
          `${pwdRows}.includes(${JSON.stringify(dir)}) || ${pwdRows}.includes(${JSON.stringify(real)})`,
          "pwd shows the pane folder",
          10000,
        );

        // The same shell process must survive hiding: tag its pid in the buffer.
        const pidRows = `(${pane()}.querySelector('.xterm-rows')?.innerText ?? '')`;
        const lastPid = `(()=>{const m=[...(${pidRows}).matchAll(/crane-pid=(\\d+)/g)];return m.length?m[m.length-1][1]:''})()`;
        // Typing while the previous command's output is still rendering drops
        // characters, so type only once the buffer has gone quiet, and confirm
        // the whole line landed before running it.
        const typeCommand = async (text: string): Promise<void> => {
          await ui.click(`${pane()}.querySelector('.xterm')`);
          await until(
            async () => {
              const first = await ui.read<string>(`${pane()}.querySelector('.xterm-rows')?.innerText ?? ''`);
              await delay(150);
              const second = await ui.read<string>(`${pane()}.querySelector('.xterm-rows')?.innerText ?? ''`);
              return first === second && second.trim().length > 0;
            },
            "shell quiet before typing",
            5000,
          );
          await ui.call("Input.insertText", { text });
          await ui.wait(`${pidRows}.includes(${JSON.stringify(text)})`, "typed line complete", 3000);
          await delay(100);
          await ui.key("Enter");
        };
        await typeCommand("echo crane-scrollback-marker");
        await typeCommand("echo crane-pid=$$");
        await ui.wait(
          `${pidRows}.includes('crane-scrollback-marker') && /crane-pid=\\d+/.test(${pidRows})`,
          "pid tagged in scrollback",
          10000,
        );
        const pidBefore = await ui.read<string>(lastPid);
        assert.ok(/^\d+$/.test(pidBefore), "echo $$ printed the shell pid");

        await ui.button("Show Files", pane());
        await ui.wait(`${pane()}.querySelector('[role=grid]').getBoundingClientRect().height>0`, "file list returns");
        // ⌃` is a native File-menu accelerator; deliver it as a desktop keystroke.
        ui.native('keystroke "`" using control down');
        await ui.wait(
          `!${pane()}.querySelector('[role=grid]').getBoundingClientRect().height && ${pidRows}.includes('crane-scrollback-marker')`,
          "terminal returns with scrollback",
        );

        await typeCommand("echo crane-pid=$$");
        await ui.wait(`(${pidRows}).match(/crane-pid=\\d+/g)?.length>=2`, "second pid echo", 10000);
        const pidAfter = await ui.read<string>(lastPid);
        assert.equal(pidAfter, pidBefore, "the same shell process survived hiding");

        await typeCommand("exit");
        await ui.wait("document.body.innerText.includes('Terminal session ended')", "ended toast", 15000);
        await ui.wait(`${pane()}.querySelector('[role=grid]').getBoundingClientRect().height>0`, "files after shell exit");
        await until(
          async () =>
            (await ui.read<boolean>(`${pane()}.querySelector('[role=grid]').contains(document.activeElement)`)) === true,
          "focus back in the pane grid after exit",
        );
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

        await ui.key("Escape");
        await ui.wait("!document.querySelector('[role=dialog]')", "Settings closed");
        await ui.close();
        await ui.start();
        await ui.button("Settings");
        await ui.wait("!!document.querySelector('[role=dialog]')", "Settings reopened");
        await ui.button("Transfers");
        assert.equal(await ui.read(checked), true, "the switch persisted");
        assert.equal(await ui.read<string>(value), "50", "the number persisted");
        assert.equal(await ui.read<string>(unitLabel), "Mbps", "the unit label persisted");
        await ui.key("Escape");
        await ui.wait("!document.querySelector('[role=dialog]')", "Settings closed again");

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
        assert.equal(await ui.read<string>(`${gauge}.getAttribute('aria-label')`), "Speed limited to 50 Mbps");
        await ui.wait(`(() => { const el = ${gauge}; el.focus(); return document.activeElement === el; })()`, "gauge focused");
        await ui.wait(
          `[...document.querySelectorAll('[data-slot="tooltip-content"]')].some((e) => e.textContent?.includes('Speed limited to 50 Mbps'))`,
          "gauge tooltip names the limit in Mbps",
        );

        await ui.button("Settings");
        await ui.wait("!!document.querySelector('[role=dialog]')", "Settings open to switch to bytes");
        await ui.button("Transfers");
        await ui.click(`document.querySelector('#pref-speed-unit [data-value="bytes"]')`);
        await ui.wait(
          `${selectedUnit}==='bytes' && ${value}==='6.25' && ${unitLabel}==='MB/s'`,
          "50 Mbps converts to 6.25 MB/s",
        );
        await ui.key("Escape");
        await ui.wait("!document.querySelector('[role=dialog]')", "Settings closed in bytes mode");
        assert.equal(await ui.read<string>(`${gauge}.getAttribute('aria-label')`), "Speed limited to 6.25 MB/s");
        await ui.wait(
          `(() => { const el = ${gauge}; el.blur(); el.focus(); return document.activeElement === el; })()`,
          "gauge refocused",
        );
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

        await ui.button("Collapse transfers");
        await ui.wait(`!(${button("Collapse transfers")})`, "panel collapsed");
        await ui.wait(`!!(${gauge})`, "gauge remains on the collapsed card");

        await ui.button("Settings");
        await ui.wait("!!document.querySelector('[role=dialog]')", "Settings open to disable");
        await ui.button("Transfers");
        await ui.click(`document.querySelector('label[for="pref-speed-limit"]')`);
        await ui.wait(`!(${checked})`, "speed limit switched off");
        await ui.click(`document.querySelector('#pref-speed-unit [data-value="bytes"]')`);
        await ui.wait(`${selectedUnit}==='bytes'`, "speed units switched to bytes before restart");
        await ui.key("Escape");
        await ui.wait("!document.querySelector('[role=dialog]')", "Settings closed after disabling");
        await ui.wait(`!(${gauge})`, "gauge disappears when the limit is off");

        await ui.call("Runtime.evaluate", {
          expression: `window.crane.transfer.cancel(${JSON.stringify(id)})`,
          awaitPromise: true,
        });
        await rm(dir, { recursive: true, force: true });

        await ui.close();
        await ui.start();
        await ui.button("Settings");
        await ui.wait("!!document.querySelector('[role=dialog]')", "Settings reopened for speedUnit persistence");
        await ui.button("Transfers");
        assert.equal(await ui.read<string>(selectedUnit), "bytes", "speed units persisted across restart");
        await ui.click(`document.querySelector('#pref-speed-unit [data-value="bits"]')`);
        await ui.wait(`${selectedUnit}==='bits'`, "speed units restored to default bits");
        await ui.key("Escape");
        await ui.wait("!document.querySelector('[role=dialog]')", "Settings closed after restoring default");
      },
    ],
    [
      "custom label color: swatch order, picker, hex rules and Esc scoping",
      async (ui) => {
        await mkdir(files, { recursive: true });
        await ui.go(files);
        await ui.key("k", 4);
        await ui.wait("!!document.querySelector('[role=dialog] input[aria-label=Server]')", "connect dialog");
        // The label row lives under the favorite details; turn Save as Favorite on.
        await ui.click(`document.querySelector('label[for="connect-add-favorite"]')`);
        await ui.wait(`!!document.querySelector('[role=dialog] button[aria-label="Label custom"]')`, "label swatches");

        const labels = `[...document.querySelectorAll('[role=dialog] button[aria-label^="Label "]')].map(b=>b.getAttribute('aria-label'))`;
        assert.deepEqual(await ui.read<string[]>(labels), [
          "Label none",
          "Label custom",
          "Label red",
          "Label orange",
          "Label yellow",
          "Label green",
          "Label blue",
          "Label purple",
          "Label gray",
        ]);

        const custom = `document.querySelector('[role=dialog] button[aria-label^="Label custom"]')`;
        const popup = `document.querySelector('[aria-label="Custom label color"]')`;
        const hex = `document.querySelector('[aria-label="Hex color code"]')`;
        const swatchFill = `${custom}?.querySelector('span')`;
        const pressed = `(${custom})?.getAttribute('aria-pressed')`;
        // Real key events, so the field sees each partial code rather than one
        // inserted string (the bug this pins rewrote a 3-digit prefix).
        const typeHex = async (text: string): Promise<void> => {
          await ui.click(hex, 3);
          await ui.key("a", 4, ["selectAll"]);
          let typed = "";
          for (const ch of text) {
            typed += ch;
            const code = /[0-9]/.test(ch) ? `Digit${ch}` : `Key${ch.toUpperCase()}`;
            const vk = ch.toUpperCase().charCodeAt(0);
            for (const type of ["keyDown", "keyUp"] as const)
              await ui.call("Input.dispatchKeyEvent", {
                type,
                key: ch,
                code,
                windowsVirtualKeyCode: vk,
                ...(type === "keyDown" ? { text: ch } : {}),
              });
            // The field must hold exactly what was typed so far; a normalized
            // echo of a short prefix would show up here, not after typing ends.
            await ui.wait(`/^${typed}$/i.test(${hex}?.value ?? "")`, `hex field holds ${typed}`);
          }
        };

        // First open on "no color" starts from the blue preset and keeps the rainbow.
        await ui.click(custom);
        await ui.wait(`!!(${popup})`, "picker opens");
        assert.equal(await ui.read(`!!(${custom}).querySelector('.label-swatch-rainbow')`), true, "rainbow ring shown");
        assert.match(await ui.read<string>(`${hex}?.value ?? ""`), /0A84FF/i);
        await ui.wait(`(${popup})?.contains(document.activeElement) === true`, "focus moves into the picker");

        // Esc closes only the picker, and an unchanged first open keeps the old label.
        await ui.key("Escape");
        await ui.wait(`!(${popup})`, "picker closes on Escape");
        assert.equal(await ui.read(`!!document.querySelector('[role=dialog] input[aria-label=Server]')`), true, "dialog stays");
        assert.equal(await ui.read(pressed), "false", "previous label restored");
        assert.equal(await ui.read(`!!(${custom}).querySelector('.label-swatch-rainbow')`), true, "still rainbow");
        await ui.wait(`(${custom}) === document.activeElement`, "focus returns to the swatch");

        // A first open from a preset starts on that preset's colour.
        await ui.click(`document.querySelector('[role=dialog] button[aria-label="Label green"]')`);
        await ui.click(custom);
        await ui.wait(`!!(${popup})`, "picker opens from green");
        assert.match(await ui.read<string>(`${hex}?.value ?? ""`), /30D158/i);
        await ui.key("Escape");
        await ui.wait(`!(${popup})`, "picker closes back to green");
        assert.equal(await ui.read(pressed), "false", "green restored after an unchanged open");
        assert.equal(
          await ui.read(
            `document.querySelector('[role=dialog] button[aria-label="Label green"]')?.getAttribute('aria-pressed')`,
          ),
          "true",
          "green still selected",
        );

        // Typing a 6-digit code key by key keeps every partial value (B2).
        await ui.click(custom);
        await ui.wait(`!!(${popup})`, "picker reopens from green");
        await typeHex("ff8800");
        await ui.wait(
          `getComputedStyle(${swatchFill}).backgroundColor === 'rgb(255, 136, 0)'`,
          "swatch shows the typed colour",
        );
        assert.match(await ui.read<string>(`${hex}?.value ?? ""`), /^ff8800$/i, "hex field keeps the typed code");
        await ui.key("Escape");
        await ui.wait(`!(${popup})`, "picker closes keeping the colour");
        assert.equal(await ui.read(pressed), "true", "custom label selected");

        // With a remembered colour, reopening and closing keeps custom selected (B1).
        await ui.click(custom);
        await ui.wait(`!!(${popup})`, "picker reopens on the custom colour");
        assert.match(await ui.read<string>(`${hex}?.value ?? ""`), /FF8800/i);
        await ui.key("Escape");
        await ui.wait(`!(${popup})`, "picker closes keeping the custom label");
        assert.equal(await ui.read(pressed), "true", "custom still selected after a no-change reopen");
        assert.equal(
          await ui.read(`getComputedStyle(${swatchFill}).backgroundColor`),
          "rgb(255, 136, 0)",
          "custom colour kept after a no-change reopen",
        );

        // An outside click closes the picker too, and keeps the custom label.
        await ui.click(custom);
        await ui.wait(`!!(${popup})`, "picker opens again");
        await ui.click(`document.querySelector('[role=dialog] h2')`);
        await ui.wait(`!(${popup})`, "outside click closes only the picker");
        assert.equal(await ui.read(`!!document.querySelector('[role=dialog] input[aria-label=Server]')`), true, "dialog stays");
        assert.equal(await ui.read(pressed), "true", "custom still selected after an outside click");

        // Switching to a preset and back with no change keeps custom (B1).
        await ui.click(`document.querySelector('[role=dialog] button[aria-label="Label red"]')`);
        await ui.click(custom);
        await ui.wait(`!!(${popup})`, "picker opens over a remembered colour");
        await ui.key("Escape");
        await ui.wait(`!(${popup})`, "picker closes over a remembered colour");
        assert.equal(await ui.read(pressed), "true", "custom wins over the remembered preset after Esc");

        // The 6-digit code 123456 must not become 112233 (B2).
        await ui.click(custom);
        await ui.wait(`!!(${popup})`, "picker opens for the second code");

        // A stubbed sampler pins the focus-safe pending state (N1) and the
        // single-open guard; no system picker appears.
        await ui.call("Runtime.evaluate", {
          expression:
            "(()=>{window.__realEyeDropper=window.EyeDropper;window.__dropperOpens=0;window.EyeDropper=class{open(){window.__dropperOpens++;return new Promise((res,rej)=>{window.__dropperResolve=res;window.__dropperReject=rej})}};return true})()",
        });
        const dropper = `document.querySelector('[aria-label="Pick a color from the screen"]')`;
        await ui.click(dropper);
        await ui.wait(`(${dropper})?.getAttribute('aria-busy') === 'true'`, "sampler pending");
        // Text typed while the sampler is pending yields to the picked colour.
        await typeHex("ff8");
        await ui.call("Runtime.evaluate", { expression: `window.__dropperResolve({sRGBHex:"#00FF88"}); true` });
        await ui.wait(`getComputedStyle(${swatchFill}).backgroundColor === 'rgb(0, 255, 136)'`, "eyedropper colour applied");
        await ui.wait(`(${dropper})?.getAttribute('aria-busy') === 'false'`, "sampler settled");
        await ui.wait(`/^00ff88$/i.test(${hex}?.value ?? "")`, "the picked colour replaces a pending draft");

        // Esc after sampling closes only the picker, never the connect dialog.
        await ui.key("Escape");
        await ui.wait(`!(${popup})`, "picker closes after sampling");
        // Let the dialog's exit animation pass, so a wrongly dismissed dialog
        // cannot be observed mid-unmount as still present.
        await delay(400);
        assert.equal(
          await ui.read(`!!document.querySelector('[role=dialog] input[aria-label=Server]')`),
          true,
          "dialog survives Esc after sampling",
        );
        await ui.wait(`(${custom}) === document.activeElement`, "focus returns to the swatch after sampling");

        // The aborted sampler keeps focus on its button and cannot re-open.
        await ui.click(custom);
        await ui.wait(`!!(${popup})`, "picker reopens for the abort path");
        await ui.click(dropper);
        await ui.wait(`(${dropper})?.getAttribute('aria-busy') === 'true'`, "second sampler pending");
        await ui.wait(`(${dropper})?.getAttribute('aria-disabled') === 'true'`, "eyedropper reports disabled while sampling");
        assert.equal(await ui.read(`(${dropper}) === document.activeElement`), true, "focus stays on the eyedropper");
        const opensBefore = await ui.read<number>("window.__dropperOpens");
        await ui.click(dropper);
        await delay(200);
        assert.equal(await ui.read<number>("window.__dropperOpens"), opensBefore, "a pending sampler ignores a second click");
        await ui.call("Runtime.evaluate", {
          expression: `window.__dropperReject(new DOMException("Aborted", "AbortError")); true`,
        });
        await ui.wait(`(${dropper})?.getAttribute('aria-busy') === 'false'`, "aborted sampler settles");
        assert.equal(
          await ui.read(`getComputedStyle(${swatchFill}).backgroundColor`),
          "rgb(0, 255, 136)",
          "abort changes nothing",
        );
        assert.equal(await ui.read(`(${dropper}) === document.activeElement`), true, "focus stays after the abort");
        await ui.call("Runtime.evaluate", {
          expression:
            "window.EyeDropper = window.__realEyeDropper; delete window.__realEyeDropper; delete window.__dropperOpens; delete window.__dropperResolve; delete window.__dropperReject; true",
        });

        await typeHex("123456");
        await ui.wait(`getComputedStyle(${swatchFill}).backgroundColor === 'rgb(18, 52, 86)'`, "swatch shows 123456");
        assert.match(await ui.read<string>(`${hex}?.value ?? ""`), /^123456$/i, "hex field shows 123456");

        // Invalid text never changes the colour and reverts on leaving the field.
        await ui.click(hex, 3);
        await ui.key("a", 4, ["selectAll"]);
        await ui.call("Input.insertText", { text: "zz" });
        await ui.key("Tab");
        await ui.wait(`/123456/i.test(${hex}?.value ?? "")`, "invalid hex reverts", 3000);

        // The draft clears when another control takes focus (Owl L1a).
        await typeHex("ff8");
        await ui.click(`document.querySelector('.react-colorful__saturation')`);
        await ui.wait(
          `(()=>{const el=${swatchFill};if(!el)return false;const parts=getComputedStyle(el).backgroundColor.match(/\\d+/g)?.map(Number)??[];` +
            `const code=parts.slice(0,3).map(n=>n.toString(16).padStart(2,'0')).join('');` +
            `return (${hex}?.value??'').toLowerCase()===code})()`,
          "the field follows the swatch after leaving it",
        );
        assert.notEqual(
          (await ui.read<string>(`${hex}?.value ?? ""`)).toLowerCase(),
          "ff8",
          "the draft did not survive leaving the field",
        );

        // The draft also clears when the picker closes (Owl L1b).
        await typeHex("ff8");
        await ui.key("Escape");
        await ui.wait(`!(${popup})`, "picker closes with a typed draft");
        await ui.click(custom);
        await ui.wait(`!!(${popup})`, "picker reopens after a typed draft");
        await ui.wait(`/^ffff88$/i.test(${hex}?.value ?? "")`, "the reopened field shows the committed colour");

        await ui.key("Escape");
        await ui.wait(`!(${popup})`, "picker closes before the dialog");
        await ui.key("Escape");
        await ui.wait("!document.querySelector('[role=dialog]')", "connect dialog closes");
      },
    ],
    [
      "local panes never show Add to Favorites",
      async (ui) => {
        await ui.go(files);
        assert.equal(
          await ui.read<number>(`document.querySelectorAll('[aria-label="Add to Favorites"]').length`),
          0,
          "a local pane must not offer Add to Favorites",
        );
        await ui.button("Refresh");
        assert.equal(
          await ui.read<number>(`document.querySelectorAll('[aria-label="Add to Favorites"]').length`),
          0,
          "refreshing the local pane must not add the star",
        );
      },
    ],
    [
      "two local panes: Shift+Cmd+K, availability and independent state",
      async (ui) => {
        const a = join(root, "two-a");
        const b = join(root, "two-b");
        const child = join(a, "child");
        await mkdir(child, { recursive: true });
        await mkdir(b, { recursive: true });
        await writeFile(join(a, "a.txt"), "a");
        await writeFile(join(b, "b.txt"), "b");

        assert.equal(await ui.read(`!!${openLocalButton}`), true, "the button shows with one Local pane");
        assert.equal(await ui.read(`!!document.querySelector('[data-pane="right"]')`), false, "no right pane at launch");
        await movePointer(ui, openLocalButton);
        await ui.wait(
          `[...document.querySelectorAll('[data-slot="tooltip-content"]')].some(e=>e.textContent?.includes('Open New Local Pane')&&e.textContent?.includes('⇧⌘K'))`,
          "the toolbar tooltip shows the shortcut in Apple order",
          4000,
        );
        await openSecondLocalPane(ui);
        await until(
          async () => ui.read<boolean>("document.activeElement.closest('[data-pane=\"right\"]')!==null"),
          "the new Local pane is active and focused",
        );

        // A second shortcut changes nothing.
        ui.native(twoLocalShortcut);
        await delay(300);
        assert.equal(await ui.read<number>("document.querySelectorAll('[data-pane]').length"), 2, "still two panes");
        assert.equal(await ui.read("!!document.querySelector('[role=dialog]')"), false, "no dialog or confirm");

        await ui.go(a, "left");
        await ui.go(b, "right");
        await ui.click(`${pane("right")}.querySelector('[aria-label^="Sort by Size"]')`);
        await ui.wait(
          `${pane("right")}.querySelector('[aria-label^="Sort by Size"]').getAttribute('aria-label').includes('currently ascending')`,
          "the right pane sorts independently",
        );
        await ui.select("a.txt", "left");
        assert.equal(await ui.read(selected), 1, "the left selection is kept");
        assert.equal(
          await ui.read(`document.querySelectorAll('[data-pane="right"] [aria-selected="true"]').length`),
          0,
          "the right selection is separate",
        );

        await ui.go(child, "left");
        await ui.button("Back");
        await ui.wait(`!!(${row("a.txt", "left")})`, "left Back returns");
        await ui.button("Forward");
        await ui.wait(
          `${pane("left")}.querySelector('nav[aria-label=Path]').innerText.includes('child')`,
          "left Forward returns",
        );
        await ui.wait(
          `${pane("right")}.querySelector('nav[aria-label=Path]').innerText.includes('two-b')`,
          "the right pane keeps its own folder",
        );
      },
    ],
    [
      "two local panes: copy, move, live refresh and the same folder",
      async (ui) => {
        const src = join(root, "two-src");
        const dest = join(root, "two-dest");
        const same = join(root, "two-same");
        await mkdir(src, { recursive: true });
        await mkdir(dest, { recursive: true });
        await mkdir(same, { recursive: true });
        await writeFile(join(src, "copy.txt"), "copy-content");
        await writeFile(join(src, "move.txt"), "move-content");
        await openSecondLocalPane(ui);
        await ui.go(src, "left");
        await ui.go(dest, "right");

        await ui.select("copy.txt", "left");
        await ui.key("F5");
        await until(
          async () => (await readFile(join(dest, "copy.txt"), "utf8").catch(() => "")) === "copy-content",
          "F5 copy lands",
        );

        await ui.select("move.txt", "left");
        await ui.key("F6");
        await until(
          async () => (await readFile(join(dest, "move.txt"), "utf8").catch(() => "")) === "move-content",
          "F6 move lands",
        );
        await ui.key("z", 4);
        await until(
          async () => (await readFile(join(src, "move.txt"), "utf8").catch(() => "")) === "move-content",
          "Cmd+Z restores",
        );

        await ui.go(same, "left");
        await ui.go(same, "right");
        await writeFile(join(same, "live.txt"), "live");
        await ui.wait(`!!(${row("live.txt", "left")})`, "left sees the new file");
        await ui.wait(`!!(${row("live.txt", "right")})`, "right sees the new file", 4000);

        await ui.select("live.txt", "left");
        await ui.key("F6");
        await delay(700);
        assert.equal(await readFile(join(same, "live.txt"), "utf8"), "live", "F6 in the same folder does nothing");
      },
    ],
    [
      "two local panes: close left keeps the right shell, Cmd+W closes the pane",
      async (ui) => {
        const a = join(root, "two-shell-a");
        const b = join(root, "two-shell-b");
        await mkdir(a, { recursive: true });
        await mkdir(b, { recursive: true });
        await openSecondLocalPane(ui);
        await ui.go(a, "left");
        await ui.go(b, "right");

        await ui.click(`${pane("right")}.querySelector('[aria-label="Open Terminal"]')`);
        await ui.wait(`!!${pane("right")}.querySelector('.xterm-rows')`, "right terminal opens", 10000);
        await until(
          async () =>
            (await ui.read<string>(`${pane("right")}.querySelector('.xterm-rows')?.innerText ?? ''`)).trim().length > 0,
          "right prompt appears",
          10000,
        );
        await ui.call("Input.insertText", { text: "echo two-pane-marker" });
        await ui.key("Enter");
        await ui.wait(`${pane("right")}.querySelector('.xterm-rows').innerText.includes('two-pane-marker')`, "marker printed");
        await ui.call("Input.insertText", { text: "echo two-pane-pid=$$" });
        await ui.key("Enter");
        await until(
          async () =>
            /two-pane-pid=\d+/.test(await ui.read<string>(`${pane("right")}.querySelector('.xterm-rows')?.innerText ?? ''`)),
          "shell pid printed",
          10000,
        );
        const pid = (await ui.read<string>(`${pane("right")}.querySelector('.xterm-rows').innerText`)).match(
          /two-pane-pid=(\d+)/,
        )?.[1];
        assert.ok(pid, "the pid was captured");
        assert.equal(await ui.read(`${grid("left")}.getBoundingClientRect().height>0`), true, "the left pane stays on Files");

        // Shift+Cmd+K must reach the menu, not xterm's clear binding.
        ui.native(twoLocalShortcut);
        await delay(300);
        assert.equal(
          await ui.read(`${pane("right")}.querySelector('.xterm-rows').innerText.includes('two-pane-marker')`),
          true,
          "Shift+Cmd+K did not clear the terminal",
        );

        // Close the left pane from the keyboard: the More menu needs a native
        // pointer warp, and its first swift compile can outlast CI's budget.
        await ui.click(grid("left"));
        ui.native('keystroke "w" using command down');
        await ui.wait(`!document.querySelector('[data-pane="right"]')`, "the right slot closes");
        await ui.wait(`!!${openLocalButton}`, "the toolbar button returns");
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
          await ui.read(`${pane("left")}.querySelector('.xterm-rows').innerText.includes('two-pane-pid=${pid}')`),
          true,
          "the same shell process survived the move",
        );

        // Cmd+W with two Local panes closes the active pane, not the window.
        ui.native(twoLocalShortcut);
        await ui.wait(`!!document.querySelector('[data-pane="right"] [role="grid"]')`, "right pane reopens");
        ui.native('keystroke "w" using command down');
        await ui.wait(`!document.querySelector('[data-pane="right"]')`, "Cmd+W closes the right Local pane");
        assert.equal(ui.child?.exitCode, null, "the window stays open");
        await ui.wait(`!!${openLocalButton}`, "the button returns after Cmd+W");
      },
    ],
    [
      "two local panes: closing a pane ends its shell and focus follows the survivor",
      async (ui) => {
        const a = join(root, "shell-exit-a");
        const b = join(root, "shell-exit-b");
        await mkdir(a, { recursive: true });
        await mkdir(b, { recursive: true });
        // The previous case leaves the left pane on its shell; start on files.
        await ui.button("Show Files", pane("left")).catch(() => undefined);
        await openSecondLocalPane(ui);
        await ui.go(a, "left");
        await ui.go(b, "right");

        // Closing the pane that owns a shell ends that shell, with no warning.
        await ui.click(`${pane("right")}.querySelector('[aria-label="Open Terminal"]')`);
        await ui.wait(`!!${pane("right")}.querySelector('.xterm-rows')`, "right terminal opens", 10000);
        await until(
          async () =>
            (await ui.read<string>(`${pane("right")}.querySelector('.xterm-rows')?.innerText ?? ''`)).trim().length > 0,
          "right prompt appears",
          10000,
        );
        await ui.call("Input.insertText", { text: "echo closing-pid=$$" });
        await ui.key("Enter");
        const closingPid = await shellPid(ui, "right", "closing-pid");
        assert.equal(processExists(closingPid), true, "the shell is running before the close");
        ui.native('keystroke "w" using command down');
        await ui.wait(`!document.querySelector('[data-pane="right"]')`, "Cmd+W closes the right pane");
        await until(async () => !processExists(closingPid), "the closed pane's shell exits", 10000);

        // With both panes on terminals, closing the left one leaves keyboard
        // focus in the surviving shell rather than on the body.
        await openSecondLocalPane(ui);
        await ui.go(b, "right");
        await ui.click(`${pane("right")}.querySelector('[aria-label="Open Terminal"]')`);
        await ui.wait(`!!${pane("right")}.querySelector('.xterm-rows')`, "right terminal reopens", 10000);
        await ui.click(`${pane("left")}.querySelector('[aria-label="Open Terminal"]')`);
        await ui.wait(`!!${pane("left")}.querySelector('.xterm-rows')`, "left terminal opens", 10000);
        await until(
          async () => ui.read<boolean>("document.activeElement?.closest('[data-pane=\"left\"]')!==null"),
          "the left terminal is active",
        );
        ui.native('keystroke "w" using command down');
        await ui.wait(`!document.querySelector('[data-pane="right"]')`, "Cmd+W closes the left pane");
        await until(
          async () =>
            ui.read<boolean>(
              "document.activeElement?.classList.contains('xterm-helper-textarea') && document.activeElement?.closest('[data-pane=\"left\"]')!==null",
            ),
          "focus is in the surviving shell",
          5000,
        );
        assert.equal(await ui.read<boolean>("document.activeElement===document.body"), false, "focus is not on the body");
      },
    ],
    [
      "two local panes: sidebar Open in New Pane and rebinding",
      async (ui) => {
        // Leave the left pane on Files, then click a sidebar row.
        await ui.button("Show Files", pane("left")).catch(() => undefined);
        await ui.click(settingsRow("Downloads"));
        await ui.wait(
          `${pane("left")}.querySelector('nav[aria-label=Path]').innerText.includes('Downloads')`,
          "a sidebar click navigates the only Local pane",
        );
        assert.equal(await ui.read(`!!document.querySelector('[data-pane="right"]')`), false, "no second pane yet");

        await chooseFromNativeMenu(ui, settingsRow("Downloads"), "Open in New Pane", "right-click");
        await ui.wait(`!!document.querySelector('[data-pane="right"] [role="grid"]')`, "Open in New Pane creates the pane");
        await ui.wait(
          `${pane("right")}.querySelector('nav[aria-label=Path]').innerText.includes('Downloads')`,
          "the new pane opens Downloads",
        );
        await until(
          async () => ui.read<boolean>("document.activeElement.closest('[data-pane=\"right\"]')!==null"),
          "the new pane is active",
        );
        assert.equal(await ui.read(`!!${openLocalButton}`), false, "the button hides with two Local panes");

        ui.native('keystroke "w" using command down');
        await ui.wait(`!document.querySelector('[data-pane="right"]')`, "Cmd+W closes it again");

        // Rebinding updates the tooltip and the native accelerator.
        await ui.call("Runtime.evaluate", {
          expression: 'window.crane.keybindings.set("panels.openLocalPane", "ctrl+alt+l")',
          awaitPromise: true,
        });
        // The bridge answers a Promise, so evaluate it awaited; a plain read
        // returns the pending Promise object and passes any truthy check.
        await until(async () => {
          const reply = await ui.call("Runtime.evaluate", {
            expression: "window.crane.keybindings.get().then(s=>s.effective['panels.openLocalPane']==='ctrl+alt+l')",
            awaitPromise: true,
            returnByValue: true,
          });
          return reply.result?.value === true;
        }, "the shortcut is rebound");
        await movePointer(ui, openLocalButton);
        await ui.wait(
          `[...document.querySelectorAll('[data-slot="tooltip-content"]')].some(e=>e.textContent?.includes('⌃⌥L'))`,
          "the tooltip shows the new shortcut",
          4000,
        );
        ui.native('keystroke "l" using {control down, option down}');
        await ui.wait(`!!document.querySelector('[data-pane="right"] [role="grid"]')`, "the rebound shortcut opens the pane");

        await ui
          .call("Runtime.evaluate", {
            expression: "window.crane.keybindings.resetAll()",
            awaitPromise: true,
          })
          .catch(() => undefined);
        ui.native('keystroke "w" using command down');
        await ui.wait(`!document.querySelector('[data-pane="right"]')`, "cleanup closes the right pane");
      },
    ],
  ];
}

async function pausedLocalCopy(ui: ElectronUI, dir: string): Promise<{ id: string; dest: string }> {
  const source = join(dir, "source");
  const dest = join(dir, "dest");
  await mkdir(source, { recursive: true });
  await mkdir(dest, { recursive: true });
  // Large enough that the staging file is still being written when the job is
  // paused; a started `.crane-part` must exist before the close test begins.
  await writeFile(join(source, "big.bin"), Buffer.alloc(256 * 1024 * 1024, 7));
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
}

async function waitForWindowClose(ui: ElectronUI): Promise<void> {
  await until(async () => ui.socket?.readyState !== WebSocket.OPEN, "window closed", 15000);
}

export function settingsCases(root: string): Case[] {
  return [
    [
      "native Settings: persistence through full restart and recursive folder bytes",
      async (ui) => {
        const dir = join(root, "sizes");
        await mkdir(join(dir, "nested", "empty"), { recursive: true });
        await writeFile(join(dir, "nested", "a.txt"), "123456");
        await writeFile(join(dir, "nested", "empty", "b.txt"), "12345678");
        await writeFile(join(dir, ".hidden"), "hidden");
        await ui.go(dir);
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
        await ui.key("Escape");
        await ui.wait("!document.querySelector('[role=dialog]')");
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
      "custom keybindings: recorder, conflict, persistence, live reload, reset all",
      async (ui) => {
        const dir = join(root, "keybindings");
        const file = join(ui.profile, "keybindings.json");
        await mkdir(dir);
        await ui.go(dir);
        await ui.settings();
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
        await until(async () => (await readdir(dir)).includes("untitled folder"), "⌃N created a folder on disk");
        await ui.key("Escape");
        const before = (await readdir(dir)).sort();
        await ui.key("n", 12);
        await delay(400);
        assert.deepEqual((await readdir(dir)).sort(), before);

        await ui.close();
        await ui.start();
        await ui.settings();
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
      },
    ],
    [
      "settings: liquid glass preview and window share one mapping",
      async (ui) => {
        type GlassState = {
          name: string;
          strength?: number;
          color?: number;
          enabled?: boolean;
          rt?: boolean;
          inactive?: boolean;
        };
        type GlassSurfaces = {
          theme: string;
          glass: string;
          rt: boolean;
          inactive: boolean;
          winTint: string;
          previewTint: string;
          winSidebar: string;
          previewSidebar: string;
          winSecondaryToken: string;
          previewSecondaryToken: string;
          winSecondaryColor: string;
          previewSecondaryColor: string;
          winMute: string;
          previewMute: string;
          winMuteTransition: string;
          previewMuteTransition: string;
          previewMuteDisplay: string;
          previewPlate: string;
          previewPlateDisplay: string;
          previewInactiveBase: string;
          previewInactiveBaseDisplay: string;
          previewCardOpacity: string;
          previewCardFilter: string;
          sliderDisabled: string;
          sliderTabIndex: number;
          switchDisabled: boolean;
          switchOpacity: string;
        };
        const states: GlassState[] = [
          { name: "default", strength: 50, color: 0 },
          { name: "high", strength: 100, color: 100 },
          { name: "solid", strength: 0, color: 50 },
          { name: "clear", strength: 100, color: 0 },
          { name: "off", enabled: false },
          { name: "reduce-transparency", rt: true },
          { name: "inactive", inactive: true },
          { name: "off-inactive", enabled: false, inactive: true },
          { name: "rt-inactive", rt: true, inactive: true },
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
        ).result?.value as
          | {
              appearance: string;
              glassEnabled: boolean;
              glassStrength: number;
              glassColor: number;
            }
          | undefined;
        const setPrefs = async (patch: Record<string, unknown>): Promise<void> => {
          await ui.call("Runtime.evaluate", {
            expression: `window.crane.prefs.set(${JSON.stringify(patch)})`,
            awaitPromise: true,
          });
          await delay(250);
        };
        const setReducedTransparency = async (on: boolean): Promise<void> => {
          await ui.call("Emulation.setEmulatedMedia", {
            features: on ? [{ name: "prefers-reduced-transparency", value: "reduce" }] : [],
          });
          await ui.wait(
            `matchMedia('(prefers-reduced-transparency: reduce)').matches===${on}`,
            `reduced transparency ${on ? "on" : "off"}`,
          );
        };
        const surfaces = async (): Promise<GlassSurfaces> =>
          JSON.parse(
            await ui.read<string>(
              `(()=>{const root=document.documentElement;const s=(el)=>getComputedStyle(el);const win=document.querySelector('.crane-window');const side=document.querySelector('.crane-sidebar');const plate=document.querySelector('.glass-preview-plate');const tint=document.querySelector('.glass-preview-tint');const mute=document.querySelector('.glass-preview-mute');const pside=document.querySelector('.glass-preview-sidebar');const base=document.querySelector('.glass-preview-inactive-base');const card=document.querySelector('.glass-preview-backdrop').parentElement;const slider=document.getElementById('pref-liquid-glass-strength');const sw=document.getElementById('pref-liquid-glass');const swVisible=sw?.parentElement?.querySelector('[data-slot="switch"]');return JSON.stringify({theme:root.classList.contains('dark')?'dark':'light',glass:root.dataset.glass,rt:root.hasAttribute('data-rt'),inactive:root.hasAttribute('data-window-inactive'),winTint:s(win).backgroundColor,previewTint:s(tint).backgroundColor,winSidebar:s(side).backgroundColor,previewSidebar:s(pside).backgroundColor,winSecondaryToken:s(side).getPropertyValue('--text-secondary').trim(),previewSecondaryToken:s(pside).getPropertyValue('--text-secondary').trim(),winSecondaryColor:s(side.querySelector('h2')).color,previewSecondaryColor:s(pside.querySelector('.text-text-secondary')).color,winMute:s(document.querySelector('.glass-mute')).backgroundColor,previewMute:s(mute).backgroundColor,previewMuteDisplay:s(mute).display,previewPlate:plate?s(plate).backgroundImage:'',previewPlateDisplay:plate?s(plate).display:'',previewInactiveBase:base?s(base).backgroundColor:'',previewInactiveBaseDisplay:base?s(base).display:'',previewCardOpacity:s(card).opacity,previewCardFilter:s(card).filter,winMuteTransition:s(document.querySelector('.glass-mute')).transitionProperty,previewMuteTransition:s(mute).transitionProperty,sliderDisabled:slider.getAttribute('aria-disabled'),sliderTabIndex:slider.tabIndex,switchDisabled:!!sw.disabled,switchOpacity:swVisible?s(swVisible).opacity:''})})()`,
            ),
          ) as GlassSurfaces;
        try {
          if (await ui.read("document.querySelectorAll('[role=dialog]').length")) {
            await ui.key("Escape");
            await ui.wait("!document.querySelector('[role=dialog]')", "prior settings closed");
          }
          await setPrefs({ appearance: "dark", glassEnabled: true, glassStrength: 50, glassColor: 0 });
          await ui.settings();
          await ui.button("Appearance");
          await ui.wait("!!document.querySelector('.glass-preview-plate')", "glass preview");
          const pathPreview =
            "(()=>{const section=[...document.querySelectorAll('[role=dialog] section')].find(e=>e.querySelector('h2')?.textContent.trim()==='Path bar');return section?.querySelector('h2')?.parentElement?.nextElementSibling?.lastElementChild})()";
          await ui.wait(`!!(${pathPreview})`, "path bar preview");
          const pathType = async (): Promise<{ labels: number[]; separators: number[] }> =>
            JSON.parse(
              await ui.read<string>(
                `(()=>{const p=(${pathPreview});const size=(e)=>parseFloat(getComputedStyle(e).fontSize);const labels=[...p.querySelectorAll(':scope > span > span:last-child')].map(size);const separators=[...p.querySelectorAll(':scope > span > span:first-child')].filter(e=>e.textContent.trim()==='/').map(size);return JSON.stringify({labels,separators})})()`,
              ),
            ) as { labels: number[]; separators: number[] };
          await setPrefs({ showFolderIconsInPath: false });
          await ui.wait(`!(${pathPreview}).querySelector('svg.lucide-chevron-right')`, "slash separators in path preview");
          const slashType = await pathType();
          assert.deepEqual(slashType.labels, [13, 13, 13, 13], "path preview labels are 13px in slash mode");
          assert.deepEqual(slashType.separators, [13, 13, 13], "path preview slashes are 13px");
          await setPrefs({ showFolderIconsInPath: true });
          await ui.wait(`!!(${pathPreview}).querySelector('svg.lucide-chevron-right')`, "icon separators in path preview");
          const iconType = await pathType();
          assert.deepEqual(iconType.labels, [12, 12, 12, 12], "path preview labels are 12px in icon mode");
          assert.deepEqual(iconType.separators, [], "path preview has no text separators in icon mode");
          await setPrefs({ showFolderIconsInPath: false });
          const geometry = async (): Promise<{
            cardW: number;
            left: number;
            right: number;
            centered: boolean;
            bgSize: string;
            plateW: number;
            plateH: number;
          }> =>
            JSON.parse(
              await ui.read<string>(
                `(()=>{const card=document.querySelector('.glass-preview-backdrop').parentElement;const win=document.querySelector('.glass-preview-window');const plate=document.querySelector('.glass-preview-plate');const bg=getComputedStyle(document.querySelector('.glass-preview-backdrop'));const c=card.getBoundingClientRect();const w=win.getBoundingClientRect();const p=plate.getBoundingClientRect();return JSON.stringify({cardW:c.width,left:w.left-c.left,right:c.right-w.right,centered:Math.abs((w.left-c.left)-(c.right-w.right))<=1,bgSize:bg.backgroundSize,plateW:p.width,plateH:p.height})})()`,
              ),
            ) as {
              cardW: number;
              left: number;
              right: number;
              centered: boolean;
              bgSize: string;
              plateW: number;
              plateH: number;
            };
          await ui.read("(()=>{window.resizeTo(1280,800);return true})()");
          await delay(400);
          const wide = await geometry();
          assert.equal(Math.round(wide.cardW), 536, "preview card at the 860px dialog");
          assert.equal(wide.centered, true, "mini window centered at 536");
          assert.equal(wide.bgSize, "536px 156px", "backdrop drawn at its natural size");
          assert.equal(Math.round(wide.plateW), 380, "plate fills the mini window");
          assert.equal(Math.round(wide.plateH), 138, "plate is the visible material region");
          await ui.read("(()=>{window.resizeTo(820,800);return true})()");
          await delay(500);
          const narrow = await geometry();
          assert.equal(Math.round(narrow.cardW), 448, "preview card at the minimum window");
          assert.equal(narrow.centered, true, "mini window centered at 448");
          assert.equal(narrow.bgSize, "536px 156px", "backdrop centre-crops, never stretches");
          assert.equal(Math.round(narrow.plateW), 380, "plate stays fixed at the minimum width");
          assert.equal(Math.round(narrow.plateH), 138, "plate height stays fixed");
          await ui.read("(()=>{window.resizeTo(1280,800);return true})()");
          await delay(400);
          for (const theme of ["dark", "light"] as const) {
            await setPrefs({ appearance: theme });
            await ui.wait(`document.documentElement.classList.contains('dark')===${theme === "dark"}`, `${theme} appearance`);
            for (const state of states) {
              await setPrefs({
                glassEnabled: state.enabled ?? true,
                glassStrength: state.strength ?? 50,
                glassColor: state.color ?? 0,
              });
              await setReducedTransparency(state.rt === true);
              if (state.inactive) {
                await ui.read("document.documentElement.setAttribute('data-window-inactive','')");
              } else {
                await ui.read("document.documentElement.removeAttribute('data-window-inactive')");
              }
              await delay(150);
              const s = await surfaces();
              const label = `${theme}/${state.name}`;
              const opaque = state.enabled === false || state.rt === true;
              assert.equal(s.theme, theme, `${label} theme`);
              assert.equal(s.glass, opaque ? "off" : "on", `${label} glass state`);
              assert.equal(s.rt, state.rt === true, `${label} reduced-transparency state`);
              assert.equal(s.inactive, state.inactive === true, `${label} inactive state`);
              assert.equal(s.previewCardOpacity, "1", `${label} preview is not dimmed`);
              assert.equal(s.previewCardFilter, "none", `${label} preview is not filtered`);
              assert.equal(s.sliderDisabled, opaque ? "true" : "false", `${label} slider disabled state`);
              assert.equal(s.sliderTabIndex, opaque ? -1 : 0, `${label} slider tab stop`);
              assert.equal(s.switchDisabled, state.rt === true, `${label} switch disabled state`);
              assert.equal(s.switchOpacity, state.rt === true ? "0.5" : "1", `${label} switch disabled opacity`);
              assert.equal(s.winMuteTransition, opaque ? "none" : "background-color", `${label} window mute transition`);
              assert.equal(s.previewMuteTransition, opaque ? "none" : "background-color", `${label} preview mute transition`);
              assert.equal(s.winSecondaryToken, s.previewSecondaryToken, `${label} secondary token`);
              assert.equal(s.winSecondaryColor, s.previewSecondaryColor, `${label} secondary color`);
              const material = (state.color ?? 0) > 0 ? "menu" : "sidebar";
              assert.ok(s.previewPlate.includes(`${theme}-${material}`), `${label} material plate`);
              assert.ok(sameColor(s.previewTint, s.winTint), `${label} chrome tint: ${s.previewTint} vs ${s.winTint}`);
              assert.ok(
                sameColor(s.previewSidebar, s.winSidebar),
                `${label} sidebar tint: ${s.previewSidebar} vs ${s.winSidebar}`,
              );
              assert.ok(sameColor(s.previewMute, s.winMute), `${label} mute tint: ${s.previewMute} vs ${s.winMute}`);
              if (opaque) {
                assert.equal(s.previewPlateDisplay, "none", `${label} opaque plate`);
                assert.equal(s.previewInactiveBaseDisplay, "none", `${label} opaque inactive base`);
                assert.equal(s.previewMuteDisplay, "none", `${label} opaque mute layer`);
              } else if (state.inactive) {
                assert.equal(s.previewPlateDisplay, "none", `${label} inactive plate`);
                assert.equal(s.previewInactiveBaseDisplay, "block", `${label} inactive base`);
                assert.ok(
                  sameColor(s.previewInactiveBase, theme === "dark" ? "rgb(40, 40, 40)" : "rgb(240, 240, 240)"),
                  `${label} inactive gray: ${s.previewInactiveBase}`,
                );
                assert.equal(s.previewMuteDisplay, "block", `${label} inactive mute layer`);
              } else {
                assert.equal(s.previewInactiveBaseDisplay, "none", `${label} active inactive base`);
                assert.equal(s.previewPlateDisplay, "block", `${label} glass plate`);
              }
            }
          }
        } finally {
          await ui.read("document.documentElement.removeAttribute('data-window-inactive')");
          await setReducedTransparency(false);
          if (original) await setPrefs(original);
          if (await ui.read("document.querySelectorAll('[role=dialog]').length")) {
            await ui.key("Escape");
            await ui.wait("!document.querySelector('[role=dialog]')", "settings closed after the glass check");
          }
        }
      },
    ],
    [
      "settings: liquid glass slider keys, snap, reset, blur and zero crossing",
      async (ui) => {
        const original = (
          await ui.call("Runtime.evaluate", {
            expression: "window.crane.prefs.get()",
            awaitPromise: true,
            returnByValue: true,
          })
        ).result?.value as { appearance: string; glassEnabled: boolean; glassStrength: number; glassColor: number } | undefined;
        const prefs = async (): Promise<{ glassStrength: number; glassColor: number }> =>
          (
            await ui.call("Runtime.evaluate", {
              expression: "window.crane.prefs.get()",
              awaitPromise: true,
              returnByValue: true,
            })
          ).result?.value as { glassStrength: number; glassColor: number };
        const setPrefs = async (patch: Record<string, unknown>): Promise<void> => {
          await ui.call("Runtime.evaluate", {
            expression: `window.crane.prefs.set(${JSON.stringify(patch)})`,
            awaitPromise: true,
          });
          await delay(250);
        };
        const slider = async (id: string): Promise<{ value: number; text: string }> =>
          JSON.parse(
            await ui.read<string>(
              `(()=>{const el=document.getElementById('${id}');return JSON.stringify({value:Number(el.getAttribute('aria-valuenow')),text:el.getAttribute('aria-valuetext')})})()`,
            ),
          ) as { value: number; text: string };
        const focus = (id: string): Promise<boolean> =>
          ui.read<boolean>(`(()=>{const el=document.getElementById('${id}');el.focus();return document.activeElement===el})()`);
        const colorPref = async (value: number): Promise<void> =>
          until(async () => (await prefs()).glassColor === value, `saved color ${value}`);
        const plate = (): Promise<string> =>
          ui.read<string>(
            `(()=>{const el=document.querySelector('.glass-preview-plate');return el?getComputedStyle(el).backgroundImage:''})()`,
          );
        const muted = (selector: string): Promise<boolean> =>
          ui.read<boolean>(
            `(()=>{const el=document.querySelector('${selector}');if(!el)return false;const parts=getComputedStyle(el).backgroundColor.match(/[\\d.]+/g)?.map(Number)??[];return (parts.length===4?parts[3]:1)>0})()`,
          );
        const pointer = async (type: "mousePressed" | "mouseReleased" | "mouseMoved", x: number, y: number): Promise<void> => {
          await ui.call("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
        };
        const keyEvent = async (type: "keyDown" | "keyUp", key: string, code: string, vk: number): Promise<void> => {
          await ui.call("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode: vk });
        };
        const doubleClickAt = async (x: number, y: number): Promise<void> => {
          for (const clickCount of [1, 2]) {
            await ui.call("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount });
            await ui.call("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount });
            await delay(50);
          }
        };
        const setRT = async (on: boolean): Promise<void> => {
          await ui.call("Emulation.setEmulatedMedia", {
            features: on ? [{ name: "prefers-reduced-transparency", value: "reduce" }] : [],
          });
          await ui.wait(
            `matchMedia('(prefers-reduced-transparency: reduce)').matches===${on}`,
            `reduced transparency ${on ? "on" : "off"}`,
          );
          await delay(250);
        };
        try {
          if (await ui.read("document.querySelectorAll('[role=dialog]').length")) {
            await ui.key("Escape");
            await ui.wait("!document.querySelector('[role=dialog]')", "prior settings closed");
          }
          await setPrefs({ appearance: "dark", glassEnabled: true, glassStrength: 50, glassColor: 0 });
          await ui.settings();
          await ui.button("Appearance");
          await ui.read("document.getElementById('pref-liquid-glass-color')?.scrollIntoView({ block: 'center' })");
          await delay(300);
          const color = "pref-liquid-glass-color";
          await focus(color);

          await ui.key("End");
          await colorPref(100);
          assert.deepEqual(await slider(color), { value: 100, text: "More color, 100%" });
          await ui.key("Home");
          await colorPref(0);
          assert.deepEqual(await slider(color), { value: 0, text: "Default" });

          await ui.key("ArrowUp");
          await colorPref(5);
          assert.equal((await slider(color)).value, 5);
          await ui.key("ArrowDown");
          await colorPref(0);
          await ui.key("ArrowRight");
          await colorPref(5);
          await ui.key("ArrowLeft");
          await colorPref(0);
          await ui.key("PageUp");
          await colorPref(25);
          await ui.key("PageDown");
          await colorPref(0);

          const rect = JSON.parse(
            await ui.read<string>(
              `(()=>{const r=document.getElementById('${color}').getBoundingClientRect();return JSON.stringify({x:r.x,y:r.y,w:r.width,h:r.height})})()`,
            ),
          ) as { x: number; y: number; w: number; h: number };
          const snapX = rect.x + 13 + (rect.w - 26) * 0.52;
          await pointer("mousePressed", snapX, rect.y + rect.h / 2);
          await pointer("mouseReleased", snapX, rect.y + rect.h / 2);
          await colorPref(50);
          assert.equal((await slider(color)).value, 50);

          await setPrefs({ glassColor: 0 });
          await colorPref(0);
          const awayRect = JSON.parse(
            await ui.read<string>(
              `(()=>{const r=document.getElementById('${color}').getBoundingClientRect();return JSON.stringify({x:r.x,y:r.y,w:r.width,h:r.height})})()`,
            ),
          ) as { x: number; y: number; w: number; h: number };
          const awayX = awayRect.x + 13 + (awayRect.w - 26) * 0.8;
          await doubleClickAt(awayX, awayRect.y + awayRect.h / 2);
          await colorPref(80);
          assert.equal((await slider(color)).value, 80, "double-click on empty track keeps the clicked value");
          await delay(500);

          await ui.key("End");
          await colorPref(100);
          const knob = `document.querySelector('#${color} span:last-child')`;
          await ui.click(knob);
          await delay(60);
          await ui.click(knob, 2);
          await colorPref(0);
          assert.deepEqual(await slider(color), { value: 0, text: "Default" });
          const tick = JSON.parse(
            await ui.read<string>(
              `(()=>{const track=document.getElementById('${color}');const knobRect=track.querySelector('span:last-child').getBoundingClientRect();const dots=[...track.querySelectorAll('span')].map(e=>e.getBoundingClientRect()).filter(r=>r.width>0&&Math.abs(r.width-4)<0.5);return JSON.stringify({knobBottom:knobRect.bottom,dotTop:dots[0]?.top??null})})()`,
            ),
          ) as { knobBottom: number; dotTop: number | null };
          assert.ok(tick.dotTop !== null && tick.dotTop >= tick.knobBottom - 0.5, "default tick clear of the knob");

          await focus(color);
          await ui.read("document.querySelector('input[aria-label=\"Search settings\"]').focus()");
          await colorPref(0);
          const blurRect = JSON.parse(
            await ui.read<string>(
              `(()=>{const r=document.getElementById('${color}').getBoundingClientRect();return JSON.stringify({x:r.x,y:r.y,w:r.width,h:r.height})})()`,
            ),
          ) as { x: number; y: number; w: number; h: number };
          const blurX = blurRect.x + 13 + (blurRect.w - 26) * 0.05;
          await focus(color);
          await pointer("mousePressed", blurX, blurRect.y + blurRect.h / 2);
          await ui.read("document.querySelector('input[aria-label=\"Search settings\"]').focus()");
          await pointer("mouseReleased", blurX, blurRect.y + blurRect.h / 2);
          await colorPref(5);
          assert.equal((await slider(color)).value, 5);

          await setPrefs({ glassColor: 0 });
          await focus(color);
          await keyEvent("keyDown", "ArrowRight", "ArrowRight", 39);
          await delay(300);
          assert.equal(await muted(".glass-preview-mute"), false, "sidebar preview has no mute before commit");
          assert.equal(await muted(".glass-mute"), false, "sidebar window has no mute before commit");
          assert.ok((await plate()).includes("dark-sidebar"), "sidebar plate during drag");
          await keyEvent("keyUp", "ArrowRight", "ArrowRight", 39);
          await colorPref(5);
          await delay(200);
          assert.equal(await muted(".glass-preview-mute"), true, "menu preview mute after commit");
          assert.equal(await muted(".glass-mute"), true, "menu window mute after commit");
          assert.ok((await plate()).includes("dark-menu"), "menu plate after commit");

          await focus(color);
          await keyEvent("keyDown", "ArrowLeft", "ArrowLeft", 37);
          await delay(300);
          assert.equal(await muted(".glass-preview-mute"), true, "menu preview keeps mute at zero");
          assert.equal(await muted(".glass-mute"), true, "menu window keeps mute at zero");
          assert.ok((await plate()).includes("dark-menu"), "menu plate during drag");
          await keyEvent("keyUp", "ArrowLeft", "ArrowLeft", 37);
          await colorPref(0);
          await delay(200);
          assert.equal(await muted(".glass-preview-mute"), false, "sidebar preview mute after commit");
          assert.equal(await muted(".glass-mute"), false, "sidebar window mute after commit");
          assert.ok((await plate()).includes("dark-sidebar"), "sidebar plate after commit");

          await setPrefs({ glassColor: 0 });
          await colorPref(0);
          await focus(color);
          await keyEvent("keyDown", "ArrowRight", "ArrowRight", 39);
          await delay(200);
          await setRT(true);
          await ui.wait(
            `document.getElementById('${color}').getAttribute('aria-disabled')==='true'`,
            "sliders disabled under RT",
          );
          assert.equal(
            await ui.read<boolean>(`document.activeElement===document.getElementById('${color}')`),
            false,
            "focused slider blurs when disabled",
          );
          await keyEvent("keyUp", "ArrowRight", "ArrowRight", 39);
          await delay(200);
          await setRT(false);
          await ui.wait(
            `document.getElementById('${color}').getAttribute('aria-disabled')==='false'`,
            "sliders enabled after RT",
          );
          await colorPref(0);
          assert.equal((await slider(color)).value, 0, "RT mid-edit clears the local draft");
          assert.equal(await muted(".glass-preview-mute"), false, "RT mid-edit clears the preview draft");

          await setPrefs({ glassColor: 0 });
          await colorPref(0);
          const dragRect = JSON.parse(
            await ui.read<string>(
              `(()=>{const r=document.getElementById('${color}').getBoundingClientRect();return JSON.stringify({x:r.x,y:r.y,w:r.width,h:r.height})})()`,
            ),
          ) as { x: number; y: number; w: number; h: number };
          const dragY = dragRect.y + dragRect.h / 2;
          await pointer("mousePressed", dragRect.x + 13 + (dragRect.w - 26) * 0.25, dragY);
          await delay(100);
          await setRT(true);
          await ui.wait(
            `document.getElementById('${color}').getAttribute('aria-disabled')==='true'`,
            "sliders disabled mid-drag",
          );
          await pointer("mouseMoved", dragRect.x + 13 + (dragRect.w - 26) * 0.6, dragY);
          await pointer("mouseReleased", dragRect.x + 13 + (dragRect.w - 26) * 0.6, dragY);
          await delay(200);
          await setRT(false);
          await ui.wait(
            `document.getElementById('${color}').getAttribute('aria-disabled')==='false'`,
            "sliders enabled after mid-drag RT",
          );
          await colorPref(0);
          assert.equal((await slider(color)).value, 0, "disabled mid-drag does not save");
          assert.equal(await muted(".glass-preview-mute"), false, "disabled mid-drag drops the mute");

          await setPrefs({ glassColor: 0 });
          await colorPref(0);
          const unrelatedRect = JSON.parse(
            await ui.read<string>(
              `(()=>{const r=document.getElementById('${color}').getBoundingClientRect();return JSON.stringify({x:r.x,y:r.y,w:r.width,h:r.height})})()`,
            ),
          ) as { x: number; y: number; w: number; h: number };
          await ui.click(knob);
          await doubleClickAt(unrelatedRect.x + 13 + (unrelatedRect.w - 26) * 0.8, unrelatedRect.y + unrelatedRect.h / 2);
          await colorPref(80);
          assert.equal((await slider(color)).value, 80, "unrelated knob click does not carry into an off-knob double-click");

          await setPrefs({ glassColor: 0 });
          await colorPref(0);
          await ui.read("window.getSelection()?.removeAllRanges()");
          const dragEnd = unrelatedRect.x + 13 + (unrelatedRect.w - 26) * 0.6;
          await pointer(
            "mousePressed",
            unrelatedRect.x + 13 + (unrelatedRect.w - 26) * 0.25,
            unrelatedRect.y + unrelatedRect.h / 2,
          );
          await pointer("mouseMoved", dragEnd, unrelatedRect.y + unrelatedRect.h / 2);
          await pointer("mouseReleased", dragEnd, unrelatedRect.y + unrelatedRect.h / 2);
          await colorPref(60);
          await doubleClickAt(dragEnd, unrelatedRect.y + unrelatedRect.h / 2);
          await colorPref(0);
          assert.equal((await slider(color)).value, 0, "knob double-click after a drag resets");
          assert.equal(
            await ui.read<string>("window.getSelection()?.toString()??''"),
            "",
            "slider double-click leaves no text selection",
          );
        } finally {
          await ui.call("Emulation.setEmulatedMedia", { features: [] });
          if (original) await setPrefs(original);
          if (await ui.read("document.querySelectorAll('[role=dialog]').length")) {
            await ui.key("Escape");
            await ui.wait("!document.querySelector('[role=dialog]')", "settings closed after slider check");
          }
        }
      },
    ],
    [
      "settings: radio focus, staged escape, history reset and about search",
      async (ui) => {
        const radioState = async (groupId: string): Promise<{ label: string; focused: boolean }> =>
          JSON.parse(
            await ui.read<string>(
              `(()=>{const group=document.getElementById('${groupId}');const checked=group.querySelector('[role=radio][aria-checked=true]');return JSON.stringify({label:checked?.innerText.trim()??'',focused:document.activeElement===checked})})()`,
            ),
          ) as { label: string; focused: boolean };
        const radioSettled = (groupId: string, label: string): string =>
          `(()=>{const group=document.getElementById('${groupId}');const checked=group?.querySelector('[role=radio][aria-checked=true]');return !!checked&&checked.innerText.trim()==='${label}'&&document.activeElement===checked})()`;
        const original = (
          await ui.call("Runtime.evaluate", {
            expression: "window.crane.prefs.get()",
            awaitPromise: true,
            returnByValue: true,
          })
        ).result?.value as { appearance: string; rowDensity: string; transferPanelSide: string } | undefined;
        try {
          if (await ui.read("document.querySelectorAll('[role=dialog]').length")) {
            await ui.key("Escape");
            await ui.wait("!document.querySelector('[role=dialog]')", "prior settings closed");
          }
          await ui.settings();

          await ui.button("Appearance");
          if (
            !(await ui.read<boolean>(
              `!!document.querySelector('#pref-appearance [role=radio][data-value="dark"][aria-checked=true]')`,
            ))
          ) {
            await ui.click(
              "[...document.querySelectorAll('#pref-appearance [role=radio]')].find(e=>e.innerText.trim()==='Dark')",
            );
          }
          await ui.read(
            `(()=>{const radio=document.querySelector('#pref-appearance [role=radio][data-value="dark"]');radio.focus();return document.activeElement===radio})()`,
          );
          await ui.key("ArrowLeft");
          await ui.wait(radioSettled("pref-appearance", "Light"), "appearance radio settles on Light with focus");
          assert.deepEqual(await radioState("pref-appearance"), { label: "Light", focused: true });
          await ui.key("ArrowDown");
          await ui.wait(radioSettled("pref-appearance", "Dark"), "appearance radio settles on Dark with focus");
          assert.deepEqual(await radioState("pref-appearance"), { label: "Dark", focused: true });

          if (
            !(await ui.read<boolean>(
              `!!document.querySelector('#pref-row-density [role=radio][data-value="comfortable"][aria-checked=true]')`,
            ))
          ) {
            await ui.click(
              "[...document.querySelectorAll('#pref-row-density [role=radio]')].find(e=>e.innerText.trim()==='Comfortable')",
            );
          }
          await ui.read(
            `(()=>{const radio=document.querySelector('#pref-row-density [role=radio][data-value="comfortable"]');radio.focus();return document.activeElement===radio})()`,
          );
          await ui.key("ArrowUp");
          await ui.wait(radioSettled("pref-row-density", "Compact"), "row density radio settles on Compact with focus");
          assert.deepEqual(await radioState("pref-row-density"), { label: "Compact", focused: true });

          if (
            !(await ui.read<boolean>(
              `!!document.querySelector('#pref-transfer-panel-side [role=radio][data-value="right"][aria-checked=true]')`,
            ))
          ) {
            await ui.click(
              "[...document.querySelectorAll('#pref-transfer-panel-side [role=radio]')].find(e=>e.innerText.trim()==='Bottom right')",
            );
          }
          await ui.read(
            `(()=>{const radio=document.querySelector('#pref-transfer-panel-side [role=radio][data-value="right"]');radio.focus();return document.activeElement===radio})()`,
          );
          await ui.key("ArrowLeft");
          await ui.wait(
            radioSettled("pref-transfer-panel-side", "Bottom left"),
            "notification corner radio settles on Bottom left with focus",
          );
          assert.deepEqual(await radioState("pref-transfer-panel-side"), { label: "Bottom left", focused: true });

          await ui.button("Favorites");
          await ui.button("Add Favorite…", "document.querySelector('[role=dialog]')");
          await ui.wait("document.body.innerText.includes('Add Favorite')", "nested favorite dialog");
          await ui.wait(
            "(()=>{const ds=[...document.querySelectorAll('[role=dialog]')];return ds.length===2 && document.activeElement?.closest('[role=dialog]')===ds[ds.length-1]})()",
            "nested favorite dialog has focus",
          );
          // Fault injection for this close only: delay animation frames so
          // Base UI's final-frame restore fires after any legacy timer.
          // Entries live in the map until delivery or cancellation, so
          // cancelAnimationFrame still works during the 100 ms delay and
          // clears whichever of the pending frame or the scheduled timer
          // sits behind the id. Both patched functions go back in a finally
          // right after the assertion, which settles outstanding delayed
          // work: with the real functions back in place, each leftover's
          // frame or timer is cancelled and its callback invoked
          // synchronously once with performance.now(), since the
          // artificial delay already made it overdue.
          // Restore rendering before the injection: the delayed restore below
          // depends on animation frames, which a hidden window suspends.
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

          await ui.button("Keybindings");
          await ui.click(`[...document.querySelectorAll('[role=dialog] button[aria-label^="Shortcut "]')][0]`);
          await ui.wait(`!!document.querySelector('[role=dialog] button[aria-label^="Recording a shortcut"]')`, "recording");
          await ui.key("Escape");
          await ui.wait(
            `!document.querySelector('[role=dialog] button[aria-label^="Recording a shortcut"]')`,
            "recording canceled",
          );
          await ui.wait(
            "document.querySelectorAll('[role=dialog]').length===1",
            "settings dialog alone after recording canceled",
          );
          assert.equal(await ui.read("document.querySelectorAll('[role=dialog]').length"), 1);
          await ui.wait(
            "document.activeElement?.closest('[role=dialog]')!==null",
            "focus returns to Settings after recording is canceled",
          );

          await ui.call("Runtime.evaluate", {
            expression: 'window.crane.keybindings.set("navigation.goUp", "cmd+alt+u")',
            awaitPromise: true,
          });
          await delay(300);
          await ui.button("Reset All to Defaults…");
          await ui.wait("document.body.innerText.includes('Reset all keybindings to defaults?')", "reset confirmation");
          await ui.key("Escape");
          await ui.wait(
            "!document.body.innerText.includes('Reset all keybindings to defaults?')",
            "reset confirmation canceled",
          );
          await ui.wait(
            "document.activeElement?.closest('[role=dialog]')!==null",
            "focus returns to Settings after the reset confirm",
          );
          await ui.call("Runtime.evaluate", { expression: "window.crane.keybindings.resetAll()", awaitPromise: true });

          await ui.button("General");
          await ui.fill(`document.querySelector('input[aria-label="Search settings"]')`, "tra");
          await ui.wait("!!document.getElementById('settings-search-result-transfers')", "settings search result");
          await ui.click("document.querySelector('[role=dialog] h2')");
          await ui.key("Escape");
          await delay(200);
          assert.equal(await ui.read<string>(`document.querySelector('input[aria-label="Search settings"]').value`), "");
          assert.equal(await ui.read("document.querySelectorAll('[role=dialog]').length"), 1);
          assert.equal(
            await ui.read(`document.activeElement===document.querySelector('input[aria-label="Search settings"]')`),
            true,
          );
          await ui.key("Escape");
          // A hidden window pauses the exit animation, so a closed dialog can
          // stay mounted with no way to finish (see ElectronUI.ensureVisible).
          // Assert the logical close first, restore rendering, then keep the
          // strict DOM-removal check for the visible case.
          await ui.wait(
            "[...document.querySelectorAll('[role=dialog]')].every((d)=>d.hasAttribute('data-closed'))",
            "settings closed after search cleared",
          );
          await ui.ensureVisible();
          await ui.wait("!document.querySelector('[role=dialog]')", "settings closed after search cleared");

          await ui.settings();
          await ui.button("Appearance");
          await ui.key("Escape");
          await ui.wait("!document.querySelector('[role=dialog]')", "settings closed");
          ui.native('keystroke "," using command down');
          await ui.wait("!!document.querySelector('[role=dialog]')", "settings reopened without navigation");
          assert.equal(
            await ui.read<string>(`document.querySelector('[role=dialog] nav button[aria-current=page]')?.innerText.trim()`),
            "Appearance",
            "last page is the reset default",
          );
          assert.equal(
            await ui.read<boolean>(`document.querySelector('[role=dialog] button[aria-label="Back"]').disabled`),
            true,
            "history resets on close",
          );
          assert.equal(
            await ui.read<boolean>(`document.querySelector('[role=dialog] button[aria-label="Forward"]').disabled`),
            true,
            "no forward history after reopen",
          );

          await ui.fill(`document.querySelector('input[aria-label="Search settings"]')`, "about");
          await delay(200);
          assert.equal(
            await ui.read<number>(
              `[...document.querySelectorAll('[role=dialog] button')].filter((b)=>b.getAttribute('aria-label')==='About Crane'||b.innerText.trim()==='About Crane').length`,
            ),
            1,
          );
          await ui.key("Enter");
          await delay(300);
          assert.equal(
            await ui.read<string>("document.querySelector('[role=dialog]').innerText.includes('GitHub Repository')"),
            true,
          );
          assert.equal(
            await ui.read<number>(`document.querySelectorAll('[role=dialog] button[aria-label="About Crane"]').length`),
            1,
          );
          await ui.key("Escape");
          await ui.wait("!document.querySelector('[role=dialog]')", "settings closed after about");
        } finally {
          if (original) {
            await ui.call("Runtime.evaluate", {
              expression: `window.crane.prefs.set({appearance:${JSON.stringify(original.appearance)},rowDensity:${JSON.stringify(original.rowDensity)},transferPanelSide:${JSON.stringify(original.transferPanelSide)}})`,
              awaitPromise: true,
            });
          }
        }
      },
    ],
    [
      "close window: idle ⌘W closes and reopens the app",
      async (ui) => {
        await ui.wait("!document.querySelector('[role=dialog]')", "no modal before ⌘W");
        ui.native('keystroke "w" using command down');
        await waitForWindowClose(ui);
        assert.equal(ui.child?.exitCode, null, "Crane stays in the Dock after Close");
        await ui.close();
        await ui.start();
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
        ui.native('keystroke "w" using command down');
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

        ui.native('keystroke "w" using command down');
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
      "close window: rebinding Disconnect moves ⌘W to Close Window",
      async (ui) => {
        try {
          await ui.call("Runtime.evaluate", {
            expression: 'window.crane.keybindings.set("panels.closeRemotePane", "cmd+shift+w")',
            awaitPromise: true,
          });
          await delay(400);
          await ui.settings();
          await ui.button("Keybindings");
          await ui.wait("document.body.innerText.includes('Disconnect from Server')", "renamed keybinding row");
          await ui.key("Escape");
          await ui.wait("!document.querySelector('[role=dialog]')", "settings closed");

          ui.native('keystroke "w" using command down');
          await waitForWindowClose(ui);
          assert.equal(ui.child?.exitCode, null, "Crane stays in the Dock after Close Window");

          await ui.close();
          await ui.start();
        } finally {
          if (ui.socket?.readyState === WebSocket.OPEN) {
            await ui.call("Runtime.evaluate", {
              expression: "window.crane.keybindings.resetAll()",
              awaitPromise: true,
            });
            for (let i = 0; i < 3 && (await ui.read<boolean>("!!document.querySelector('[role=dialog]')")); i++) {
              await ui.key("Escape");
            }
          } else {
            await ui.close();
            await ui.start();
            await ui.call("Runtime.evaluate", {
              expression: "window.crane.keybindings.resetAll()",
              awaitPromise: true,
            });
          }
        }
      },
    ],
    [
      "close window: fixed ⌘W is ignored while Settings is open",
      async (ui) => {
        try {
          await ui.call("Runtime.evaluate", {
            expression: 'window.crane.keybindings.set("panels.closeRemotePane", "cmd+shift+w")',
            awaitPromise: true,
          });
          await delay(400);
          await ui.settings();
          await ui.wait("!!document.querySelector('[role=dialog]')", "settings open before fixed ⌘W");
          ui.native('keystroke "w" using command down');
          await delay(600);
          assert.equal(ui.child?.exitCode, null, "fixed ⌘W must not quit the app through a modal");
          assert.equal(
            await ui.read<boolean>("!!document.querySelector('[role=dialog]')"),
            true,
            "settings stays open after fixed ⌘W",
          );
          await ui.key("Escape");
          await ui.wait("!document.querySelector('[role=dialog]')", "settings closed after suppressed ⌘W");
        } finally {
          if (ui.socket?.readyState === WebSocket.OPEN) {
            await ui.call("Runtime.evaluate", {
              expression: "window.crane.keybindings.resetAll()",
              awaitPromise: true,
            });
            for (let i = 0; i < 3 && (await ui.read<boolean>("!!document.querySelector('[role=dialog]')")); i++) {
              await ui.key("Escape");
            }
          }
        }
      },
    ],
    [
      "quit: ⌘Q confirms, Escape cancels, Quit exits",
      async (ui) => {
        await pausedLocalCopy(ui, join(root, "quit-paused"));
        ui.native('keystroke "q" using command down');
        await ui.wait("document.body.innerText.includes('Quit Crane?')", "quit confirmation");
        await ui.wait("document.body.innerText.includes('1\u00A0transfer is in progress')", "quit transfer copy");
        await ui.key("Escape");
        await ui.wait("!document.querySelector('[role=dialog]')", "quit prompt canceled");
        assert.equal(ui.child?.exitCode, null, "Crane stays open after Escape");

        ui.native('keystroke "q" using command down');
        await ui.wait("document.body.innerText.includes('Quit Crane?')", "quit confirmation again");
        await ui.button("Quit", "document.querySelector('[role=dialog]')");
        await until(async () => ui.child?.exitCode !== null, "Crane quit", 15000);
      },
    ],
    [
      "quit: ⌘Q with no work exits the process",
      async (ui) => {
        // The case above ends with a quit, so start one clean instance.
        await ui.start();
        await ui.wait("!!document.querySelector('[data-pane]')", "window ready for the no-work quit");
        ui.native('keystroke "q" using command down');
        await until(async () => ui.child?.exitCode !== null, "Crane quit with no work", 5000);
      },
    ],
  ];
}
