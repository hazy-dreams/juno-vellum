/**
 * The message box at the bottom of an agent's side panel: the chat
 * composer's field, corner and send button, for plain text only.
 *
 * It is filled with `--surface-base` where the chat's composer uses
 * `--surface-lift`, because the panel swaps the two: it is itself lifted, so
 * the recessed surface is the one that stands out on it.
 */

import { ArrowUp } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";

import { Button, cn, toast } from "@vellumai/design-library";

import { AutogrowTextarea } from "@/domains/chat/components/chat-composer/autogrow-textarea";
import { shouldSubmitOnEnter } from "@/domains/chat/components/chat-composer/chat-composer-utils";
import {
  COMPOSER_MOBILE_RADIUS_CLASS,
  COMPOSER_RADIUS_CLASS,
  MOBILE_CONTROL_CLASS,
  MOBILE_GLYPH_CLASS,
} from "@/domains/chat/components/chat-composer/composer-mobile-chrome";
import { useIsMobile } from "@/hooks/use-is-mobile";
import { useTranslation } from "@/i18n";
import { captureError } from "@/lib/sentry/capture-error";
import { ApiError } from "@/utils/api-errors";
import { cmdEnterToSend } from "@/utils/composer-settings";
import { isPointerCoarse } from "@/utils/pointer";

const MAX_HEIGHT_PX = 160;

export function AgentMessageBox({
  onSend,
  placeholder,
  "data-testid": testId,
}: {
  /** Rejects when the message did not go through, which restores the draft. */
  onSend: (text: string) => Promise<void>;
  placeholder: string;
  "data-testid"?: string;
}) {
  const { t } = useTranslation("chat");
  const isMobile = useIsMobile();
  const pointerCoarse = useMemo(() => isPointerCoarse(), []);
  const cmdEnterMode = cmdEnterToSend.useValue();
  const [input, setInput] = useState("");
  const sendDisabled = input.trim() === "";

  const submit = async () => {
    const text = input.trim();
    if (!text) {
      return;
    }
    setInput("");
    try {
      await onSend(text);
    } catch (err) {
      captureError(err, { context: "AgentMessageBox.send" });
      // A conflict is the agent not taking the message, and says why.
      toast.error(
        err instanceof ApiError && err.status === 409
          ? err.message
          : t("agentMessageBox.sendFailed"),
      );
      setInput((typed) => (typed ? `${text}\n${typed}` : text));
    }
  };

  return (
    <form
      data-testid={testId}
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void submit();
      }}
      className={cn(
        "flex items-end overflow-hidden bg-[var(--surface-base)]",
        isMobile
          ? `py-1.5 pl-2 pr-1.5 ${COMPOSER_MOBILE_RADIUS_CLASS}`
          : `p-2 ${COMPOSER_RADIUS_CLASS}`,
      )}
    >
      <div className="grid min-w-0 flex-1">
        <AutogrowTextarea
          value={input}
          autoComplete="off"
          data-1p-ignore
          data-lpignore="true"
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            const decision = shouldSubmitOnEnter(
              {
                key: event.key,
                shiftKey: event.shiftKey,
                metaKey: event.metaKey,
                ctrlKey: event.ctrlKey,
                isComposing: event.nativeEvent.isComposing,
                keyCode: event.keyCode,
              },
              pointerCoarse,
              {
                input,
                canSendAttachments: false,
                sendDisabled,
                attachmentsUploadingCount: 0,
                cmdEnterMode,
              },
            );
            if (decision === "ignore") {
              return;
            }
            event.preventDefault();
            if (decision === "submit") {
              void submit();
            }
          }}
          placeholder={placeholder}
          aria-label={placeholder}
          paddingClassName={isMobile ? "px-2 py-2" : "px-2 py-1"}
          maxHeightPx={MAX_HEIGHT_PX}
        />
      </div>
      <Button
        variant="accent"
        iconOnly={<ArrowUp className="h-4 w-4" strokeWidth={2.5} />}
        iconOnlyGlyphClassName={isMobile ? MOBILE_GLYPH_CLASS : undefined}
        expandOnMobile={!isMobile}
        type="submit"
        disabled={sendDisabled}
        aria-label={t("chatComposer.sendMessage")}
        className={cn("shrink-0", isMobile && MOBILE_CONTROL_CLASS)}
      />
    </form>
  );
}
