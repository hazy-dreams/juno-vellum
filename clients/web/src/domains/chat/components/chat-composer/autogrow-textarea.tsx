import type { ComponentProps } from "react";

const TEXT_CLASS = "col-start-1 row-start-1 text-chat";

/**
 * The composer's text field: one line that grows with its text up to
 * `maxHeightPx`, then scrolls. Place it in a `grid` container.
 *
 * CSS Grid hidden-mirror technique: a hidden div mirrors the text in the same
 * grid cell, so the cell sizes to it and the textarea stretches to fit with no
 * JS height measurement. That avoids the iOS WKWebView re-dispatch bug
 * entirely: no DOM geometry mutation means no re-fired input events.
 * https://css-tricks.com/the-cleanest-trick-for-autogrowing-textareas/
 */
export function AutogrowTextarea({
  value,
  paddingClassName,
  maxHeightPx,
  ...props
}: Omit<ComponentProps<"textarea">, "className" | "rows" | "style"> & {
  value: string;
  paddingClassName: string;
  maxHeightPx: number;
}) {
  return (
    <>
      <div
        aria-hidden
        className={`pointer-events-none overflow-hidden whitespace-pre-wrap break-words ${TEXT_CLASS} ${paddingClassName}`}
        style={{
          fontFamily: "inherit",
          letterSpacing: "inherit",
          maxHeight: `${maxHeightPx}px`,
        }}
      >
        <span className="invisible">{value}</span>
        <span className="invisible"> </span>
      </div>
      <textarea
        {...props}
        value={value}
        rows={1}
        className={`w-full resize-none overflow-y-auto border-none bg-transparent text-[var(--content-default)] placeholder:text-[var(--content-disabled)] focus:outline-none disabled:opacity-50 ${TEXT_CLASS} ${paddingClassName}`}
        style={{ maxHeight: `${maxHeightPx}px` }}
      />
    </>
  );
}
