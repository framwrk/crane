import { expect, test } from "bun:test";
import { RecoveredEditsNoticeView } from "../src/renderer/src/components/feedback/RecoveredEditsNotice";
import { platform } from "../src/shared/platform/platform.utils";
import { renderToStaticMarkup } from "react-dom/server";

const noop = (): void => {};

function render(notice: { count: number; folder: string; ids: string[] } | null): string {
  return renderToStaticMarkup(
    <RecoveredEditsNoticeView
      notice={notice}
      onReveal={noop}
      onDismiss={noop}
    />,
  );
}

test("keeps an empty live region mounted before any recovery", () => {
  expect(render(null)).toBe('<p role="status" aria-live="polite" class="sr-only"></p>');
});

test("announces the recovery count from the live region, not the card", () => {
  const markup = render({ count: 2, folder: "/tmp/recovered", ids: ["a", "b"] });

  expect(markup.match(/role="status"/g)).toHaveLength(1);
  expect(markup).toContain(
    '<p role="status" aria-live="polite" class="sr-only">2\u00A0edited files were kept because they hadn’t finished uploading</p>',
  );
  expect(markup).toContain(
    '<p aria-hidden="true" class="wrap-break-word">2\u00A0edited files were kept because they hadn’t finished uploading</p>',
  );
  expect(markup).toContain(`>${platform.reveal}</button>`);
  expect(markup).toContain(">Dismiss</button>");
  expect(markup).not.toContain('aria-label="Dismiss"');
  expect(markup).not.toMatch(/<div[^>]*role="status"/);
});
