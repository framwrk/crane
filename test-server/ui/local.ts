import { type ElectronUI, button, delay, dialogInput, grid, pane, row, until } from "./electron";
import { cp, mkdir, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { join } from "node:path";

export type Case = [string, (ui: ElectronUI) => Promise<void>];
const names = `[...document.querySelectorAll('[data-pane="left"] [role="row"]')].map(e=>e.querySelector('[role="gridcell"]').textContent.trim())`;
const selected = `document.querySelectorAll('[data-pane="left"] [aria-selected="true"]').length`;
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
        assert.equal(Math.round(header.header), 54, "pane header is 54px including the hairline");
        assert.equal(Math.round(header.border * 2) / 2, 1, "pane header keeps a 1px hairline");
        assert.equal(Math.round(header.title), 22, "pane title row is 22px");
        assert.equal(Math.round(header.path), 22, "pane path row is 22px");
        assert.equal(Math.round(header.top), 3, "pane header has 3px above the title row");
        assert.equal(Math.round(header.middle), 3, "pane header has 3px between rows");
        assert.equal(Math.round(header.bottom), 3, "pane header has 3px below the path row");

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
  ];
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
        await ui.wait(`!!(${button("Shortcut ⌘ ⇧ N for New Folder, press to change")})`, "New Folder default binding listed");

        await ui.button("Shortcut ⌘ ⇧ N for New Folder, press to change");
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
        await ui.wait(`!!(${button("Shortcut ⌘ ⇧ N for New Folder, press to change")})`, "external edit reloaded live");

        await ui.button("Reset All to Defaults…");
        await ui.wait("document.body.innerText.includes('Reset all keybindings to defaults?')", "reset all confirmation");
        await ui.button("Reset");
        await until(async () => (await readFile(file, "utf8")) === "{}\n", "reset all wrote an empty overrides file");
        await ui.wait(`!document.querySelector('[title="Modified"]')`, "reset all cleared modified markers");
        assert.equal(await readFile(file, "utf8"), "{}\n");
        await rm(file, { force: true });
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
          await delay(200);
          assert.deepEqual(await radioState("pref-appearance"), { label: "Light", focused: true });
          await ui.key("ArrowDown");
          await delay(200);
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
          await delay(200);
          assert.deepEqual(await radioState("pref-row-density"), { label: "Compact", focused: true });

          await ui.button("Transfers");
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
          await delay(200);
          assert.deepEqual(await radioState("pref-transfer-panel-side"), { label: "Bottom left", focused: true });

          await ui.button("Favorites");
          await ui.button("Add Favorite…", "document.querySelector('[role=dialog]')");
          await ui.wait("document.body.innerText.includes('Add Favorite')", "nested favorite dialog");
          await ui.key("Escape");
          await ui.wait("document.querySelectorAll('[role=dialog]').length===1", "nested dialog closed first");
          await ui.wait(
            "document.activeElement?.closest('[role=dialog]')!==null",
            "focus returns to Settings after the nested dialog",
          );

          await ui.button("Keybindings");
          await ui.click(`[...document.querySelectorAll('[role=dialog] button[aria-label^="Shortcut "]')][0]`);
          await ui.wait(`!!document.querySelector('[role=dialog] button[aria-label^="Recording a shortcut"]')`, "recording");
          await ui.key("Escape");
          await ui.wait(
            `!document.querySelector('[role=dialog] button[aria-label^="Recording a shortcut"]')`,
            "recording canceled",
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
  ];
}
