import { Fragment, memo } from "react";

import type { TranscriptItem } from "@/domains/chat/transcript/types";
import { TranscriptRow } from "@/domains/chat/transcript/transcript-row";
import type { LatestTurnRowProps } from "@/domains/chat/transcript/latest-turn-row";

export interface LatestTurnResponseProps extends Omit<
  LatestTurnRowProps,
  "anchorMessage" | "responseItems"
> {
  responseItems: TranscriptItem[];
  isStreaming: boolean;
}

/** Shared renderer for the response rows after the latest user anchor. */
export const LatestTurnResponse = memo(function LatestTurnResponse({
  responseItems,
  isStreaming,
  responseArtifactsByKey,
  stepSessionsByKey,
  ...rowProps
}: LatestTurnResponseProps) {
  const lastMessageItem = responseItems.findLast(
    (item) => item.kind === "message",
  );
  return responseItems.map((response) => (
    <Fragment key={response.key}>
      <TranscriptRow
        item={response}
        {...rowProps}
        responseArtifacts={responseArtifactsByKey?.get(response.key)}
        stepSession={stepSessionsByKey?.[response.key]}
        isStreaming={isStreaming}
        isLatestMessage={response === lastMessageItem}
      />
    </Fragment>
  ));
});
