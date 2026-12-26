import {
  type PointerEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";

import { useTranslation } from "@/i18n";
import { cn } from "@/utils/misc";
import { usePointerCoarse } from "@/utils/pointer";

import { type HelperPageInput, PAGE_KEYS } from "./helper-page-input";

/** How long a finger has to rest before moving it drags something. */
const HOLD_MS = 400;
/** How far a finger may slip and still tap. */
const SLIP_PX = 8;
const WHEEL_LINE_PX = 16;

interface Touch {
  pointerId: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  moved: boolean;
  dragging: boolean;
  holdTimer: ReturnType<typeof setTimeout> | undefined;
}

interface HelperPageSurfaceProps {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  label: string;
  /** Whether what the user does here goes to the page. */
  active: boolean;
  /** Fill the height and pan sideways, instead of showing the whole page. */
  zoomed: boolean;
  send: (event: HelperPageInput) => void;
  toPage: (at: { clientX: number; clientY: number }) => {
    x: number;
    y: number;
    scale: number;
  };
}

/**
 * The picture of a helper's page, usable like the page itself. A mouse and
 * keyboard are passed on as they are. With a finger, tapping clicks, dragging
 * moves around, and holding first drags something on the page.
 */
export function HelperPageSurface({
  canvasRef,
  label,
  active,
  zoomed,
  send: sendInput,
  toPage,
}: HelperPageSurfaceProps) {
  const { t } = useTranslation("chat");
  const touchScreen = usePointerCoarse();
  const viewportRef = useRef<HTMLDivElement>(null);
  const typingRef = useRef<HTMLTextAreaElement>(null);
  const touchRef = useRef<Touch | null>(null);
  const mouseHeldRef = useRef(false);

  const send = (event: HelperPageInput) => {
    if (active) {
      sendInput(event);
    }
  };
  const point = (at: { clientX: number; clientY: number }) => {
    const { x, y } = toPage(at);
    return { x, y };
  };

  /** Pan the picture, and scroll the page by what the picture has no room for. */
  const moveAround = (
    at: { clientX: number; clientY: number },
    deltaX: number,
    deltaY: number,
  ) => {
    const viewport = viewportRef.current;
    if (!viewport) {
      return;
    }
    const { scrollLeft, scrollTop } = viewport;
    viewport.scrollBy(deltaX, deltaY);
    const { x, y, scale } = toPage(at);
    const restX = (deltaX - (viewport.scrollLeft - scrollLeft)) * scale;
    const restY = (deltaY - (viewport.scrollTop - scrollTop)) * scale;
    if (Math.abs(restX) >= 1 || Math.abs(restY) >= 1) {
      send({ type: "scroll", x, y, deltaX: restX, deltaY: restY });
    }
  };

  const onWheelRef = useRef<(event: WheelEvent) => void>(() => {});
  useLayoutEffect(() => {
    onWheelRef.current = (event) => {
      if (!active) {
        return;
      }
      event.preventDefault();
      const unit =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE ? WHEEL_LINE_PX : 1;
      send({
        type: "scroll",
        ...point(event),
        deltaX: event.deltaX * unit,
        deltaY: event.deltaY * unit,
      });
    };
  });
  useEffect(() => {
    // React listens passively, which can't stop a sideways swipe going back.
    const viewport = viewportRef.current;
    const onWheel = (event: WheelEvent) => onWheelRef.current(event);
    viewport?.addEventListener("wheel", onWheel, { passive: false });
    return () => viewport?.removeEventListener("wheel", onWheel);
  }, []);

  useEffect(() => {
    if (active && !touchScreen) {
      typingRef.current?.focus();
    }
  }, [active, touchScreen]);

  const onPointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    if (event.pointerType !== "touch") {
      if (active && event.button === 0) {
        event.currentTarget.setPointerCapture(event.pointerId);
        mouseHeldRef.current = true;
        typingRef.current?.focus();
        send({ type: "press", ...point(event) });
      }
      return;
    }
    if (touchRef.current) {
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    const start = point(event);
    const touch: Touch = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      moved: false,
      dragging: false,
      holdTimer: undefined,
    };
    if (active) {
      touch.holdTimer = setTimeout(() => {
        touch.dragging = true;
        send({ type: "press", ...start });
      }, HOLD_MS);
    }
    touchRef.current = touch;
  };

  const onPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    if (event.pointerType !== "touch") {
      send({ type: "move", ...point(event) });
      return;
    }
    const touch = touchRef.current;
    if (touch?.pointerId !== event.pointerId) {
      return;
    }
    if (touch.dragging) {
      send({ type: "move", ...point(event) });
      return;
    }
    const slipped = Math.hypot(
      event.clientX - touch.startX,
      event.clientY - touch.startY,
    );
    if (!touch.moved && slipped < SLIP_PX) {
      return;
    }
    touch.moved = true;
    clearTimeout(touch.holdTimer);
    moveAround(event, touch.lastX - event.clientX, touch.lastY - event.clientY);
    touch.lastX = event.clientX;
    touch.lastY = event.clientY;
  };

  const onPointerEnd = (event: PointerEvent<HTMLCanvasElement>) => {
    if (event.pointerType !== "touch") {
      if (mouseHeldRef.current) {
        mouseHeldRef.current = false;
        send({ type: "release", ...point(event) });
      }
      return;
    }
    const touch = touchRef.current;
    if (touch?.pointerId !== event.pointerId) {
      return;
    }
    touchRef.current = null;
    clearTimeout(touch.holdTimer);
    if (touch.dragging) {
      send({ type: "release", ...point(event) });
    } else if (!touch.moved && event.type === "pointerup") {
      send({ type: "click", ...point(event) });
    }
  };

  const typeOut = (field: HTMLTextAreaElement) => {
    if (field.value) {
      send({ type: "text", text: field.value });
      field.value = "";
    }
  };

  return (
    <div
      ref={viewportRef}
      // Panning the picture must not swipe the sidebar open.
      data-owns-horizontal-drag
      className={cn(
        "relative min-h-0 flex-1 overflow-hidden bg-[var(--surface-base)]",
        !zoomed && "flex items-center justify-center",
      )}
    >
      <canvas
        ref={canvasRef}
        role="img"
        aria-label={label}
        className={cn(
          "touch-none select-none [-webkit-touch-callout:none]",
          zoomed ? "h-full w-auto max-w-none" : "max-h-full max-w-full",
        )}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        // Keeps the keyboard with the typing field below.
        onMouseDown={(event) => event.preventDefault()}
        onContextMenu={(event) => event.preventDefault()}
      />
      {active && !touchScreen && (
        // Off screen, so the browser turns keys, accents and pasting into text.
        <textarea
          ref={typingRef}
          className="sr-only"
          aria-label={t("helperPage.typeAria")}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          onKeyDown={(event) => {
            const { key, nativeEvent } = event;
            // Shift+Tab leaves the page, so the keyboard isn't trapped in it.
            if (
              !PAGE_KEYS.has(key) ||
              nativeEvent.isComposing ||
              event.metaKey ||
              event.ctrlKey ||
              event.altKey ||
              (key === "Tab" && event.shiftKey)
            ) {
              return;
            }
            event.preventDefault();
            send({ type: "key", key: event.shiftKey ? `Shift+${key}` : key });
          }}
          onInput={(event) => {
            if (!(event.nativeEvent as InputEvent).isComposing) {
              typeOut(event.currentTarget);
            }
          }}
          onCompositionEnd={(event) => typeOut(event.currentTarget)}
        />
      )}
    </div>
  );
}
