import type { ChangelogSection } from "@shared/changelog/changelog.types";
import { Fragment } from "react";
import { cn } from "@renderer/lib/utils";
import { inlineSegments } from "@shared/changelog/changelog.utils";
import { kindLabel } from "@/lib/changelog";

/** One changelog entry; backtick spans render as code. */
export function ChangeText({ text }: { text: string }): React.JSX.Element {
  return (
    <>
      {inlineSegments(text).map((segment, index) =>
        segment.code ? (
          <code
            key={index}
            className="rounded-[4px] bg-[var(--fill)] px-1 py-px font-mono text-[11.5px]"
          >
            {segment.text}
          </code>
        ) : (
          <Fragment key={index}>{segment.text}</Fragment>
        ),
      )}
    </>
  );
}

/** A release's sections as labelled bullet lists. */
export function ReleaseSections({
  sections,
  className,
}: {
  sections: ChangelogSection[];
  className?: string;
}): React.JSX.Element {
  return (
    <div className={cn("flex flex-col gap-3", className)}>
      {sections.map((section) => (
        <div key={section.kind}>
          <p className="text-text-secondary text-[11px] leading-4 font-semibold tracking-[0.04em] uppercase">
            {kindLabel(section.kind)}
          </p>
          <ul className="mt-1 flex flex-col gap-1">
            {section.items.map((item, index) => (
              <li
                key={index}
                className="text-foreground relative pl-3 text-[13px] leading-[18px] text-pretty before:absolute before:top-[7px] before:left-0.5 before:size-1 before:rounded-full before:bg-[var(--text-tertiary)]"
              >
                <ChangeText text={item} />
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
