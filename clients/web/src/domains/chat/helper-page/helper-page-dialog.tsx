import type { HelperPageDialog as PageDialog } from "@vellumai/assistant-api";
import { Button, Input, Modal } from "@vellumai/design-library";
import { useState } from "react";

import { useTranslation } from "@/i18n";

import type { HelperPageInput } from "./helper-page-input";

/** A popup of the page's own, for the person using the page to answer. */
export function HelperPageDialog({
  dialog,
  send,
}: {
  dialog: PageDialog;
  send: (event: HelperPageInput) => void;
}) {
  const { t } = useTranslation("chat");
  const [text, setText] = useState(dialog.defaultValue);
  const prompt = dialog.type === "prompt";
  const answer = (accept: boolean) =>
    send({
      type: "answer",
      dialog: dialog.number,
      accept,
      text: accept && prompt ? text : undefined,
    });

  return (
    <Modal.Root open onOpenChange={() => answer(false)}>
      <Modal.Content
        size="sm"
        hideCloseButton
        // The second click of a double click must not answer.
        onInteractOutside={(event) => event.preventDefault()}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            answer(true);
          }}
        >
          <Modal.Header>
            <Modal.Title>{t("helperPage.dialogTitle")}</Modal.Title>
          </Modal.Header>
          <Modal.Body>
            <Modal.Description className="break-words whitespace-pre-wrap">
              {dialog.type === "beforeunload"
                ? t("helperPage.dialogLeave")
                : dialog.message}
            </Modal.Description>
            {prompt && (
              <Input
                className="mt-3"
                value={text}
                onChange={(event) => setText(event.target.value)}
                aria-label={dialog.message}
              />
            )}
          </Modal.Body>
          <Modal.Footer>
            {dialog.type !== "alert" && (
              <Button variant="outlined" onClick={() => answer(false)}>
                {t("helperPage.dialogCancel")}
              </Button>
            )}
            <Button type="submit">{t("helperPage.dialogAccept")}</Button>
          </Modal.Footer>
        </form>
      </Modal.Content>
    </Modal.Root>
  );
}
