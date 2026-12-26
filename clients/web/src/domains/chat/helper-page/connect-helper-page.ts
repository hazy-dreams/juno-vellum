import { toast } from "@vellumai/design-library/components/toast";

import {
  helperpagesByPageControlPost,
  helperpagesByPageControlReleasePost,
  helperpagesByPageInputPost,
} from "@/generated/daemon/sdk.gen";
import { t } from "@/i18n";
import { captureError } from "@/lib/sentry/capture-error";

import { type HelperPageInput, queueInput } from "./helper-page-input";
import {
  watchHelperPage,
  type WatchHelperPageOptions,
} from "./watch-helper-page";

/** How many events the assistant accepts at once. */
const MAX_EVENTS = 200;

interface ConnectHelperPageOptions extends Pick<
  WatchHelperPageOptions,
  "assistantId" | "page" | "onPage" | "onPicture" | "onDisconnected"
> {
  onClosed: () => void;
}

export interface HelperPageConnection {
  stepIn: () => void;
  giveBack: () => void;
  /** Pass on what the person did. Ignored unless they stepped in. */
  send: (event: HelperPageInput) => void;
  /** Stop watching, and give the page back if the person had stepped in. */
  close: () => void;
}

/** Watch a helper's page, and use it. */
export function connectHelperPage({
  onClosed,
  ...page
}: ConnectHelperPageOptions): HelperPageConnection {
  const viewerId = crypto.randomUUID();
  const target = {
    path: { assistant_id: page.assistantId, page: page.page },
    throwOnError: true,
  } as const;
  const closed = new AbortController();
  const queue: HelperPageInput[] = [];
  let steppedIn = false;
  let last: Promise<unknown> = Promise.resolve();

  void watchHelperPage({ ...page, viewerId, signal: closed.signal }).then(
    () => {
      if (!closed.signal.aborted) {
        onClosed();
      }
    },
  );

  /** One request after another, so none overtakes on a slow connection. */
  const inOrder = (
    request: () => Promise<unknown>,
    onError: (error: unknown) => void,
  ) => {
    last = last.then(request).catch(onError);
  };

  const sendQueued = async () => {
    while (queue.length > 0) {
      await helperpagesByPageInputPost({
        ...target,
        body: { viewerId, events: queue.splice(0, MAX_EVENTS) },
      });
    }
  };

  const giveBack = () => {
    if (!steppedIn) {
      return;
    }
    steppedIn = false;
    inOrder(
      () =>
        helperpagesByPageControlReleasePost({ ...target, body: { viewerId } }),
      (error) => {
        captureError(error, { context: "helper-page-give-back" });
        toast.error(t("chat:helperPage.giveBackFailed"));
      },
    );
  };

  return {
    stepIn: () => {
      steppedIn = true;
      inOrder(
        () => helperpagesByPageControlPost({ ...target, body: { viewerId } }),
        (error) => {
          captureError(error, { context: "helper-page-step-in" });
          toast.error(t("chat:helperPage.stepInFailed"));
        },
      );
    },
    giveBack,
    send: (event) => {
      if (!steppedIn) {
        return;
      }
      const waiting = queue.length > 0;
      queueInput(queue, event);
      if (!waiting) {
        inOrder(sendQueued, (error) => {
          // What follows was meant for a page that got the input before it.
          queue.length = 0;
          captureError(error, {
            context: "helper-page-input",
            bestEffort: true,
          });
        });
      }
    },
    close: () => {
      closed.abort();
      giveBack();
    },
  };
}
