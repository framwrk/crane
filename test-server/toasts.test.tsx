import { expect, test } from "bun:test";
import { RecoveredEditsNoticeView } from "../src/renderer/src/components/feedback/RecoveredEditsNotice";
import { ToastsView } from "../src/renderer/src/components/feedback/Toasts";
import { renderToStaticMarkup } from "react-dom/server";
import { toastsClearTransferPanel } from "../src/renderer/src/lib/toast-clearance.utils";

const noop = (): void => {};

function render(side: "left" | "right", notice: { count: number; folder: string; ids: string[] } | null): string {
  return renderToStaticMarkup(
    <ToastsView
      side={side}
      toasts={[{ id: 1, message: "Transfer complete", kind: "success" }]}
      notice={
        <RecoveredEditsNoticeView
          notice={notice}
          onReveal={noop}
          onDismiss={noop}
        />
      }
    />,
  );
}

test("toasts and the recovery notice follow the left notification corner", () => {
  const markup = render("left", { count: 1, folder: "/tmp/recovered", ids: ["a"] });

  expect(markup).toContain("left-3");
  expect(markup).not.toContain("right-5");
  expect(markup).toContain("absolute");
  expect(markup).not.toContain("fixed");
  expect(markup).toContain("max-w-[calc(100%-1.5rem)]");
  expect(markup).toContain("Transfer complete");
  expect(markup).toContain("1\u00A0edited file was kept because it hadn’t finished uploading");
});

test("the right corner keeps the panel-aligned inset", () => {
  const markup = render("right", null);

  expect(markup).toContain("right-5");
  expect(markup).not.toContain("left-3");
});

test("toasts clear the transfer panel and stay below the toolbar in either corner", () => {
  for (const side of ["left", "right"] as const) {
    const markup = render(side, null);
    expect(markup).toContain("--transfer-panel-clearance, 2rem");
    expect(markup).toContain("max-height:calc");
    expect(markup).toContain("overflow-y-auto");
  }

  expect(toastsClearTransferPanel(0)).toBe(false);
  expect(toastsClearTransferPanel(1)).toBe(true);
});

test("the toast column stays click-through while its cards stay interactive", () => {
  const markup = render("right", { count: 1, folder: "/tmp/recovered", ids: ["a"] });
  const stack = /^<div class="([^"]*)"/.exec(markup)?.[1] ?? "";
  const scroll = /<div class="([^"]*overflow-y-auto[^"]*)"/.exec(markup)?.[1] ?? "";

  expect(stack).toContain("pointer-events-none");
  expect(stack).not.toContain("pointer-events-auto");
  expect(scroll).toContain("overflow-y-auto");
  expect(markup).toContain("pointer-events-auto");
});
