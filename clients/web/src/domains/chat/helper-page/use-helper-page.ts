import { toast } from "@vellumai/design-library/components/toast";
import type {
  HelperPageControl,
  HelperPagePicture,
} from "@vellumai/assistant-api";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  helperpagesByPageControlPost,
  helperpagesByPageControlReleasePost,
} from "@/generated/daemon/sdk.gen";
import { useOrgHeaderReadiness } from "@/hooks/use-is-org-ready";
import { t } from "@/i18n";
import { captureError } from "@/lib/sentry/capture-error";

import { createInputSender } from "./helper-page-input";
import { watchHelperPage } from "./watch-helper-page";

interface HelperPageTarget {
  assistantId: string;
  page: string;
  viewerId: string;
}

export interface HelperPageState {
  status: "connecting" | "live" | "closed";
  url: string;
  title: string;
  control: HelperPageControl;
}

const CONNECTING: HelperPageState = {
  status: "connecting",
  url: "",
  title: "",
  control: "none",
};

export function newViewerId(): string {
  return crypto.randomUUID();
}

/** Take over a helper's page. Resolves to whether that worked. */
async function takePage({
  assistantId,
  page,
  viewerId,
}: HelperPageTarget): Promise<boolean> {
  try {
    await helperpagesByPageControlPost({
      path: { assistant_id: assistantId, page },
      body: { viewerId },
      throwOnError: true,
    });
    return true;
  } catch (error) {
    captureError(error, { context: "helper-page-step-in" });
    toast.error(t("chat:helperPage.stepInFailed"));
    return false;
  }
}

async function releasePage({
  assistantId,
  page,
  viewerId,
}: HelperPageTarget): Promise<void> {
  try {
    await helperpagesByPageControlReleasePost({
      path: { assistant_id: assistantId, page },
      body: { viewerId },
      throwOnError: true,
    });
  } catch (error) {
    captureError(error, { context: "helper-page-give-back" });
    toast.error(t("chat:helperPage.giveBackFailed"));
  }
}

/** A live view of a helper's page, drawn onto `canvasRef`. */
export function useHelperPage({
  assistantId,
  page,
  viewerId,
}: HelperPageTarget) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pageSizeRef = useRef({ width: 1, height: 1 });
  const [state, setState] = useState(CONNECTING);
  const ready = useOrgHeaderReadiness() === "ready";

  useEffect(() => {
    if (!ready) {
      return;
    }
    setState(CONNECTING);
    const stopped = new AbortController();
    const { signal } = stopped;
    void watchHelperPage({
      assistantId,
      page,
      viewerId,
      signal,
      onPage: ({ url, title, control }) =>
        setState({ status: "live", url, title, control }),
      onPicture: async (picture) => {
        const canvas = canvasRef.current;
        if (canvas) {
          await draw(canvas, picture, signal);
          pageSizeRef.current = picture;
        }
      },
      onDisconnected: () =>
        setState((current) => ({ ...current, status: "connecting" })),
    }).then(() => {
      if (!signal.aborted) {
        setState((current) => ({
          ...current,
          status: "closed",
          control: "none",
        }));
      }
    });
    return () => stopped.abort();
  }, [assistantId, page, viewerId, ready]);

  const input = useMemo(
    () => createInputSender({ assistantId, page, viewerId }),
    [assistantId, page, viewerId],
  );

  const stepIn = useCallback(
    () => input.inOrder(() => takePage({ assistantId, page, viewerId })),
    [input, assistantId, page, viewerId],
  );

  /** Give the page back to its helper, after what the person did last. */
  const giveBack = useCallback(
    () => input.finish(() => releasePage({ assistantId, page, viewerId })),
    [input, assistantId, page, viewerId],
  );

  /** Where on the page a point on the screen is. */
  const toPage = useCallback((at: { clientX: number; clientY: number }) => {
    const box = canvasRef.current?.getBoundingClientRect();
    const size = pageSizeRef.current;
    const scale = box?.width ? size.width / box.width : 1;
    return {
      x: (at.clientX - (box?.left ?? 0)) * scale,
      y: (at.clientY - (box?.top ?? 0)) * scale,
      scale,
    };
  }, []);

  return { canvasRef, state, send: input.send, stepIn, giveBack, toPage };
}

async function draw(
  canvas: HTMLCanvasElement,
  { jpeg }: HelperPagePicture,
  signal: AbortSignal,
): Promise<void> {
  const image = new Image();
  image.src = `data:image/jpeg;base64,${jpeg}`;
  await image.decode();
  if (signal.aborted) {
    return;
  }
  // Setting the size clears the canvas, which would flicker.
  if (
    canvas.width !== image.naturalWidth ||
    canvas.height !== image.naturalHeight
  ) {
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
  }
  canvas.getContext("2d")?.drawImage(image, 0, 0);
}
