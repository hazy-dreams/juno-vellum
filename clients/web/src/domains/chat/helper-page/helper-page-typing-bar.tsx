import { Button, Input } from "@vellumai/design-library";
import { CornerDownLeft, Delete } from "lucide-react";
import { useState } from "react";

import { useTranslation } from "@/i18n";

import type { HelperPageInput } from "./helper-page-input";

/** Typing into a helper's page from a touch screen. */
export function HelperPageTypingBar({
  send,
}: {
  send: (event: HelperPageInput) => void;
}) {
  const { t } = useTranslation("chat");
  const [text, setText] = useState("");
  return (
    <form
      className="flex shrink-0 items-center gap-2 p-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (text) {
          send({ type: "text", text });
          setText("");
        }
      }}
    >
      <Input
        className="min-w-0 flex-1"
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder={t("helperPage.typePlaceholder")}
        aria-label={t("helperPage.typeAria")}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="one-time-code"
        enterKeyHint="send"
      />
      <Button type="submit" size="large" disabled={!text}>
        {t("helperPage.type")}
      </Button>
      <Button
        size="large"
        variant="outlined"
        iconOnly={<Delete />}
        aria-label={t("helperPage.backspaceAria")}
        onClick={() => send({ type: "key", key: "Backspace" })}
      />
      <Button
        size="large"
        variant="outlined"
        iconOnly={<CornerDownLeft />}
        aria-label={t("helperPage.enterAria")}
        onClick={() => send({ type: "key", key: "Enter" })}
      />
    </form>
  );
}
