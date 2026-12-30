/**
 * The process-wide queue for everything a client learns about a conversation:
 * its stream events, and in a worker the hand-off that says they are saved.
 * Tasks run one at a time in the order they were added.
 */

import { getLogger } from "../util/logger.js";

const log = getLogger("event-publish-queue");

let tail = Promise.resolve();

export function enqueueEventPublish(task: () => Promise<void>): Promise<void> {
  tail = tail.then(task).catch((err: unknown) => {
    log.warn({ err }, "event publish task threw");
  });
  return tail;
}
