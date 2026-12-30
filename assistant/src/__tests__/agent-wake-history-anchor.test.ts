/**
 * A client loads `/messages` and replays the stream events newer than the
 * `seq` the response carries. Whatever a wake has saved must be at or below
 * that `seq`, or the client draws it a second time, under the newest message.
 *
 * A wake runs in the daemon or, for a schedule, in a worker that reaches the
 * daemon over IPC. This process plays both: code counts as the daemon's when it
 * runs inside `daemon`, which the stubbed IPC client enters for each call.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { beforeEach, expect, mock, test } from "bun:test";

import type { AgentLoopRunOptions } from "../agent/loop.js";
import type { Conversation } from "../daemon/conversation.js";
import { CONVERSATION_SYNC_IPC_METHODS } from "../ipc/routes/conversation-sync-ipc-routes.js";
import { EVENTS_IPC_METHODS } from "../ipc/routes/events-ipc-routes.js";
import { createConversation } from "../persistence/conversation-crud.js";
import { initializeDb } from "../persistence/db-init.js";
import { ensurePromptFiles } from "../prompts/system-prompt.js";
import type { Message } from "../providers/types.js";
import {
  __resetWakeChainForTests,
  wakeAgentForOpportunity,
} from "../runtime/agent-wake.js";
import { enqueueEventPublish } from "../runtime/event-publish-queue.js";
import { handleListMessages } from "../runtime/routes/conversation-routes.js";
import { mockProcessingClaim } from "./helpers/mock-processing-claim.js";

const daemon = new AsyncLocalStorage<boolean>();
const inDaemon = () => daemon.getStore() === true;

const streamState = {
  ...(await import("../runtime/assistant-stream-state.js")),
};
const { getReplayWindow } = streamState;
mock.module("../runtime/assistant-stream-state.js", () => ({
  ...streamState,
  isStreamSeqStampingDisabled: () => !inDaemon(),
  getCurrentSeq: () => (inDaemon() ? streamState.getCurrentSeq() : 0),
  stampAndBuffer: (...args: Parameters<typeof streamState.stampAndBuffer>) => {
    if (inDaemon()) {
      streamState.stampAndBuffer(...args);
    }
  },
}));
mock.module("../runtime/process-role.js", () => ({
  isMainDaemonProcess: inDaemon,
  markCurrentProcessAsMainDaemon: () => {},
}));
mock.module("../ipc/cli-client.js", () => ({
  cliIpcCall: async (method: string, params: { body: unknown }) => {
    await Bun.sleep(1);
    const { body } = JSON.parse(JSON.stringify(params));
    const result = await daemon.run(true, async () =>
      ({ ...EVENTS_IPC_METHODS, ...CONVERSATION_SYNC_IPC_METHODS })[method]!({
        body,
      }),
    );
    return { ok: true, result };
  },
}));

await initializeDb();

beforeEach(() => {
  ensurePromptFiles();
  __resetWakeChainForTests();
});

type Run = (
  options: AgentLoopRunOptions,
) => Promise<{ history: Message[]; exitReason: null }>;

async function wake(conversationId: string, run: Run) {
  const messages: Message[] = [];
  const target = {
    conversationId,
    currentCallSite: "mainAgent",
    toolsDisabledDepth: 0,
    hasNoClient: false,
    agentLoop: { run, setSystemPrompt: () => {} },
    messages,
    trimAgedSightFrames: (msgs: Message[]) => msgs,
    getMessages: () => messages,
    ...mockProcessingClaim(),
    canHandoffAtCheckpoint: () => false,
    setTrustContext: () => {},
    getTurnChannelContext: () => null,
    getTurnInterfaceContext: () => null,
    drainQueue: async () => {},
    kickDrainQueue: async () => {},
    maybeCompact: async () => null,
    buildCurrentSystemPrompt: () => "system",
    syncLoopSystemPrompt: () => {},
    systemPrompt: "",
    modelOverride: undefined,
  } as unknown as Conversation;
  await wakeAgentForOpportunity(
    {
      conversationId,
      hint: "Background command completed",
      source: "background-tool",
      persistTriggerAsEvent: true,
    },
    { resolveTarget: async () => target },
  );
}

/** What a client that loads the conversation now would replay onto it. */
async function replayedOntoHistory(conversationId: string) {
  await enqueueEventPublish(async () => {});
  const { seq } = (await handleListMessages({
    queryParams: { conversationId, page: "latest" },
  })) as { seq: number | null };
  const shown = [
    "ui_surface_show",
    "assistant_text_delta",
    "tool_use_start",
    "tool_result",
  ];
  return getReplayWindow(seq ?? 0, undefined, conversationId)!
    .map((e) => e.message)
    .filter((m) => shown.includes(m.type))
    .map((m) => ("text" in m ? m.text : m.type));
}

async function wakeTwiceAndLoad() {
  const { id } = createConversation("two background commands");

  await wake(id, async ({ messages, onEvent }) => {
    await onEvent({ type: "text_delta", text: "first reply" });
    return {
      history: [
        ...messages,
        {
          role: "assistant",
          content: [{ type: "text", text: "first reply" }],
        },
      ],
      exitReason: null,
    };
  });
  expect(await replayedOntoHistory(id)).toEqual([]);

  await wake(id, async ({ messages, onEvent, onCheckpoint }) => {
    const step: Message[] = [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu-1", name: "bash", input: {} }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu-1", content: "ok" }],
      },
    ];
    await onEvent({ type: "tool_use", id: "tu-1", name: "bash", input: {} });
    await onEvent({
      type: "tool_result",
      toolUseId: "tu-1",
      content: "ok",
      isError: false,
    });
    await onCheckpoint!({
      turnIndex: 0,
      toolCount: 1,
      hasToolUse: true,
      history: [...messages, ...step],
    });
    expect(await replayedOntoHistory(id)).toEqual([]);

    await onEvent({ type: "text_delta", text: "second reply" });
    expect(await replayedOntoHistory(id)).toEqual(["second reply"]);
    return {
      history: [
        ...messages,
        ...step,
        {
          role: "assistant",
          content: [{ type: "text", text: "second reply" }],
        },
      ],
      exitReason: null,
    };
  });
  expect(await replayedOntoHistory(id)).toEqual([]);
}

test("a client that loads mid-wake replays only what the wake has not saved", () =>
  daemon.run(true, wakeTwiceAndLoad));

test("the same holds for a wake running in a worker", () =>
  daemon.run(false, wakeTwiceAndLoad));
