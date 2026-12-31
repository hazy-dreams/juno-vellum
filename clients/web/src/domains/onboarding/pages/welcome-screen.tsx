import { useNavigate } from "react-router";

import {
  WelcomeScreenCopy,
  WelcomeScreenShell,
} from "@/components/auth-welcome-screen";
import { SETUP_NAVIGATE } from "@/domains/onboarding/onboarding-navigation";
import { hasAssistants } from "@/lib/local-mode";
import { useTranslation } from "@/i18n";
import { canRestoreBackups } from "@/runtime/local-mode-host";
import { routes } from "@/utils/routes";
import { Button } from "@vellumai/design-library/components/button";

/**
 * `/assistant/welcome`, the local client's front door: create an assistant,
 * open one that is already here, or bring one back from a backup.
 */
export function WelcomeScreen() {
  const { t } = useTranslation("onboarding");
  const navigate = useNavigate();
  const go = (to: string) => () => void navigate(to, SETUP_NAVIGATE);

  return (
    <WelcomeScreenShell animateAvatarWaveIn>
      <WelcomeScreenCopy>
        <Button
          variant="primary"
          size="large"
          fullWidth
          onClick={go(routes.onboarding.hosting)}
        >
          {t("welcome.create")}
        </Button>
        {hasAssistants() && (
          <Button
            variant="outlined"
            size="large"
            fullWidth
            onClick={go(routes.selectAssistant)}
          >
            {t("welcome.openExisting")}
          </Button>
        )}
        {canRestoreBackups() && (
          <Button
            variant="ghost"
            size="large"
            fullWidth
            onClick={go(routes.restore)}
          >
            {t("welcome.restore")}
          </Button>
        )}
      </WelcomeScreenCopy>
    </WelcomeScreenShell>
  );
}
