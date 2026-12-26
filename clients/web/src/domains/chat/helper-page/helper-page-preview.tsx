import { Button } from "@vellumai/design-library";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router";

import { SectionLabel } from "@/components/detail-primitives";
import { subagentsByIdPageGetOptions } from "@/generated/daemon/@tanstack/react-query.gen";
import { useIsOrgReady } from "@/hooks/use-is-org-ready";
import { useTranslation } from "@/i18n";
import { routes } from "@/utils/routes";

import type { HelperPageScreenState } from "./helper-page-screen";
import { useHelperPage } from "./use-helper-page";

interface HelperPagePreviewProps {
  assistantId: string;
  helperId: string;
}

/**
 * The live page of a browsing helper, in its details. Shows nothing for
 * helpers without an open page, or on assistants that can't tell.
 */
export function HelperPagePreview({
  assistantId,
  helperId,
}: HelperPagePreviewProps) {
  const { data } = useQuery({
    ...subagentsByIdPageGetOptions({
      path: { assistant_id: assistantId, id: helperId },
    }),
    enabled: useIsOrgReady(),
  });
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
  const { canvasRef, state } = useHelperPage({ assistantId, page });

  const open = (stepIn: boolean) =>
    navigate(routes.helperPage(page), {
      state: { stepIn } satisfies HelperPageScreenState,
    });

  if (state.status === "closed") {
    return null;
  }
  return (
    // The helper may not have opened its page yet.
    <div hidden={!state.url}>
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
        <Button onClick={() => open(true)}>{t("helperPage.stepIn")}</Button>
      </div>
    </div>
  );
}
