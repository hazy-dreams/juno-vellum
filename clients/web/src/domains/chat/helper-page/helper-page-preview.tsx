import { Button } from "@vellumai/design-library";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";

import { SectionLabel } from "@/components/detail-primitives";
import { subagentsByIdPageGetOptions } from "@/generated/daemon/@tanstack/react-query.gen";
import { useIsOrgReady } from "@/hooks/use-is-org-ready";
import { useTranslation } from "@/i18n";
import { routes } from "@/utils/routes";

import type { HelperPageScreenState } from "./helper-page-screen";
import { newViewerId, useHelperPage } from "./use-helper-page";

/** How often to check whether a running helper has opened its page yet. */
const LOOK_AGAIN_MS = 3_000;

interface HelperPagePreviewProps {
  assistantId: string;
  helperId: string;
  running: boolean;
}

/**
 * The live page of a browsing helper, in its details. Shows nothing for
 * helpers without an open page, or on assistants that can't tell.
 */
export function HelperPagePreview({
  assistantId,
  helperId,
  running,
}: HelperPagePreviewProps) {
  const orgReady = useIsOrgReady();
  const { data, refetch } = useQuery({
    ...subagentsByIdPageGetOptions({
      path: { assistant_id: assistantId, id: helperId },
    }),
    enabled: orgReady,
    refetchOnWindowFocus: false,
    refetchInterval: ({ state }) =>
      running && !state.error && !state.data?.page ? LOOK_AGAIN_MS : false,
  });
  useEffect(() => {
    // It may have opened its page after the last check.
    if (orgReady && !running) {
      void refetch();
    }
  }, [orgReady, running, refetch]);
  return data?.page ? (
    <LivePage key={data.page} assistantId={assistantId} page={data.page} />
  ) : null;
}

function LivePage({
  assistantId,
  page,
}: {
  assistantId: string;
  page: string;
}) {
  const { t } = useTranslation("chat");
  const navigate = useNavigate();
  const [viewerId] = useState(newViewerId);
  const { canvasRef, state, stepIn, giveBack } = useHelperPage({
    assistantId,
    page,
    viewerId,
  });

  const leftRef = useRef(false);
  useEffect(() => {
    leftRef.current = false;
    return () => {
      leftRef.current = true;
    };
  }, []);

  const open = (steppedIn: boolean) =>
    navigate(routes.helperPage(page), {
      state: { viewerId, steppedIn } satisfies HelperPageScreenState,
    });

  if (state.status === "closed") {
    return null;
  }
  return (
    <div>
      <SectionLabel as="h3">{t("helperPage.title")}</SectionLabel>
      <canvas
        ref={canvasRef}
        role="img"
        aria-label={state.title || t("helperPage.title")}
        className="block h-auto w-full rounded-lg border border-[var(--border-hover)] bg-[var(--surface-base)]"
      />
      <div className="mt-2 flex justify-end gap-2">
        <Button variant="outlined" onClick={() => open(false)}>
          {t("helperPage.open")}
        </Button>
        <Button
          onClick={async () => {
            if (!(await stepIn())) {
              return;
            }
            if (leftRef.current) {
              void giveBack();
            } else {
              open(true);
            }
          }}
        >
          {t("helperPage.stepIn")}
        </Button>
      </div>
    </div>
  );
}
