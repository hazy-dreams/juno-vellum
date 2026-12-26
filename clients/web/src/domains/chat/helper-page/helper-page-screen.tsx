import { Button, Typography } from "@vellumai/design-library";
import { ChevronLeft } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router";

import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";
import { useTranslation } from "@/i18n";
import { useChatLayoutSlotsStore } from "@/components/layout/chat-layout-slots-store";
import { usePointerCoarse } from "@/utils/pointer";
import { routes } from "@/utils/routes";

import { DesktopStatus } from "../desktop/desktop-status";
import { HelperPageSurface } from "./helper-page-surface";
import { HelperPageTypingBar } from "./helper-page-typing-bar";
import { newViewerId, stepIn, useHelperPage } from "./use-helper-page";

/** What the live picture in the chat hands over when it opens this screen. */
export interface HelperPageScreenState {
  viewerId: string;
  steppedIn: boolean;
}

// Spelled out rather than templated so the catalog-usage guard sees each key.
const CONTROL_KEY = {
  none: "helperPage.watching",
  starting: "helperPage.starting",
  yours: "helperPage.yours",
  other: "helperPage.other",
} as const;

/** Route host for a helper's page, watched and used at full size. */
export function HelperPageScreen() {
  const { page } = useParams<{ page: string }>();
  return page ? <HelperPageView key={page} page={page} /> : null;
}

function HelperPageView({ page }: { page: string }) {
  const { t } = useTranslation("chat");
  const assistantId = useActiveAssistantId();
  const navigate = useNavigate();
  const location = useLocation();
  const touchScreen = usePointerCoarse();
  const handedOver = location.state as HelperPageScreenState | null;
  const [viewerId] = useState(() => handedOver?.viewerId ?? newViewerId());
  // Kept here too, since the live view may not have said so yet.
  const steppedInRef = useRef(handedOver?.steppedIn ?? false);
  const [zoomed, setZoomed] = useState(true);
  const target = { assistantId, page, viewerId };
  const { canvasRef, state, send, giveBack, toPage } = useHelperPage(target);
  const { status, control, title, url } = state;
  const mine = control === "yours" || control === "starting";

  const leftRef = useRef(false);
  useEffect(() => {
    leftRef.current = false;
    return () => {
      leftRef.current = true;
      // Strict mode mounts the screen again right away, which isn't leaving.
      queueMicrotask(() => {
        if (leftRef.current && steppedInRef.current) {
          void giveBack();
        }
      });
    };
  }, [giveBack]);

  const setTopBarCenter = useChatLayoutSlotsStore.use.setTopBarCenter();
  useEffect(() => {
    setTopBarCenter(
      <Typography variant="body-medium-default" className="truncate">
        {title || t("helperPage.title")}
      </Typography>,
    );
    return () => setTopBarCenter(null);
  }, [setTopBarCenter, title, t]);

  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      <div className="flex shrink-0 items-center gap-2 p-2">
        <Button
          variant="ghost"
          iconOnly={<ChevronLeft />}
          aria-label={t("helperPage.back")}
          onClick={() =>
            location.key === "default"
              ? navigate(routes.assistant)
              : navigate(-1)
          }
        />
        <div className="min-w-0 flex-1">
          <Typography
            as="p"
            variant="body-small-default"
            className="truncate"
            title={url}
          >
            {url}
          </Typography>
          {status === "live" && (
            <Typography
              as="p"
              variant="body-small-default"
              className="text-[var(--content-secondary)]"
              aria-live="polite"
            >
              {control === "yours" && touchScreen
                ? t("helperPage.yoursTouch")
                : t(CONTROL_KEY[control])}
            </Typography>
          )}
        </div>
        {touchScreen && status === "live" && (
          <Button variant="ghost" onClick={() => setZoomed(!zoomed)}>
            {zoomed ? t("helperPage.showAll") : t("helperPage.zoomIn")}
          </Button>
        )}
        {status === "live" &&
          (mine ? (
            <Button onClick={() => void giveBack()}>
              {t("helperPage.done")}
            </Button>
          ) : (
            <Button
              onClick={() => {
                steppedInRef.current = true;
                void stepIn(target);
              }}
            >
              {t("helperPage.stepIn")}
            </Button>
          ))}
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <HelperPageSurface
          canvasRef={canvasRef}
          label={title || t("helperPage.title")}
          active={status === "live" && control === "yours"}
          zoomed={touchScreen && zoomed}
          send={send}
          toPage={toPage}
        />
        {status !== "live" && (
          <div className="absolute inset-0 bg-[var(--surface-base)]">
            <DesktopStatus
              loading={status === "connecting"}
              message={
                status === "connecting"
                  ? t("helperPage.connecting")
                  : t("helperPage.closed")
              }
            />
          </div>
        )}
      </div>
      {touchScreen && status === "live" && control === "yours" && (
        <HelperPageTypingBar send={send} />
      )}
    </div>
  );
}
