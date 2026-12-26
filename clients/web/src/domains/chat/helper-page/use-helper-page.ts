import type {
  HelperPageControl,
  HelperPageDialog,
  HelperPagePicture,
} from "@vellumai/assistant-api";
import { useCallback, useEffect, useRef, useState } from "react";

import { useOrgHeaderReadiness } from "@/hooks/use-is-org-ready";

import {
  connectHelperPage,
  type HelperPageConnection,
} from "./connect-helper-page";
import type { HelperPageInput } from "./helper-page-input";

export interface HelperPageState {
  status: "connecting" | "live" | "closed";
  url: string;
  title: string;
  control: HelperPageControl;
  dialog?: HelperPageDialog;
}

const CONNECTING: HelperPageState = {
  status: "connecting",
  url: "",
  title: "",
  control: "none",
};

/** A live view of a helper's page, drawn onto `canvasRef`. */
export function useHelperPage({
  assistantId,
  page,
}: {
  assistantId: string;
  page: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pageSizeRef = useRef({ width: 1, height: 1 });
  const connectionRef = useRef<HelperPageConnection | null>(null);
  const [state, setState] = useState(CONNECTING);
  const ready = useOrgHeaderReadiness() === "ready";

  useEffect(() => {
    if (!ready) {
      return;
    }
    setState(CONNECTING);
    const left = new AbortController();
    const connection = connectHelperPage({
      assistantId,
      page,
      onPage: ({ url, title, control, dialog }) =>
        setState({ status: "live", url, title, control, dialog }),
      onPicture: async (picture) => {
        const canvas = canvasRef.current;
        if (canvas) {
          await draw(canvas, picture, left.signal);
          pageSizeRef.current = picture;
        }
      },
      onDisconnected: () =>
        setState((current) => ({ ...current, status: "connecting" })),
      onClosed: () =>
        setState((current) => ({
          ...current,
          status: "closed",
          control: "none",
        })),
    });
    connectionRef.current = connection;
    return () => {
      left.abort();
      connection.close();
    };
  }, [assistantId, page, ready]);

  const stepIn = useCallback(() => connectionRef.current?.stepIn(), []);
  const giveBack = useCallback(() => connectionRef.current?.giveBack(), []);
  const send = useCallback(
    (event: HelperPageInput) => connectionRef.current?.send(event),
    [],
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

  return { canvasRef, state, send, stepIn, giveBack, toPage };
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
