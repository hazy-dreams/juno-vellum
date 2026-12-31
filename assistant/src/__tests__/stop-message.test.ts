/**
 * Typing "stop" in a chat stops the running turn at once, whoever may not stop
 * it does not, and the message itself still reaches the assistant.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

mock.module("../runtime/gateway-client.js", () => ({
  deliverChannelReply: async () => {},
}));

/** What fetching a Slack DM's earlier messages waits for. */
let slackHistory: Promise<void> = Promise.resolve();
mock.module("../messaging/providers/slack/backfill.js", () => ({
  backfillDm: () => slackHistory.then(() => []),
  backfillThread: async () => [],
  backfillThreadWindow: async () => [],
  backfillThreadWindowPage: async () => ({ messages: [], hasMore: false }),
}));

/** What transcribing a voice message waits for. */
let transcription: Promise<void> = Promise.resolve();
mock.module("../runtime/routes/inbound-stages/transcribe-audio.js", () => ({
  tryTranscribeAudioAttachments: () =>
    transcription.then(() => ({ status: "no_audio" })),
}));

import type { TrustVerdict } from "@vellumai/gateway-client";

import type { Conversation } from "../daemon/conversation.js";
import { CONVERSATION_BUSY_MESSAGE } from "../daemon/conversation-messaging.js";
import {
  clearConversations,
  setConversation,
} from "../daemon/conversation-registry.js";
import { isStopMessage, stopRunningWork } from "../daemon/stop-message.js";
import type { TrustContext } from "../daemon/trust-context-types.js";
import {
  nextArrival,
  recordStop,
  wasStoppedSince,
} from "../daemon/waiting-channel-turns.js";
import { uploadAttachment } from "../persistence/attachments-store.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { messages } from "../persistence/schema/index.js";
import { sweepFailedEvents } from "../runtime/channel-retry-sweep.js";
import type { MessageProcessor } from "../runtime/http-types.js";
import type { AbortReason } from "../util/abort-reasons.js";
import {
  handleChannelInbound,
  setAdapterProcessMessage,
} from "./helpers/channel-test-adapter.js";
import { bridgeState } from "./helpers/gateway-guardian-requests-store-bridge.js";

await initializeDb();

const settle = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 20));

/** A conversation whose turn lets go as soon as it is aborted. */
function fakeConversation(trust?: TrustContext) {
  let processing = false;
  const idleWaiters = new Set<() => void>();
  const aborts: string[] = [];
  const conversation = {
    abortController: null as AbortController | null,
    isProcessing: () => processing,
    getTurnOrRestingTrust: () => trust,
    claimCompactionNotice: () => false,
    waitForIdle: () =>
      new Promise<boolean>((resolve) => idleWaiters.add(() => resolve(true))),
    abort: (reason: AbortReason) => {
      aborts.push(reason.kind);
      if (processing) {
        finish();
      }
    },
  };
  const start = (
    controller: AbortController | null = new AbortController(),
  ) => {
    processing = true;
    conversation.abortController = controller;
  };
  const finish = () => {
    processing = false;
    conversation.abortController = null;
    for (const notify of [...idleWaiters]) {
      idleWaiters.delete(notify);
      notify();
    }
  };
  return { conversation, aborts, start, finish };
}

let sent = 0;
let channel: "telegram" | "slack";
function text(
  content: string,
  trustClass: TrustVerdict["trustClass"],
  attachmentIds?: string[],
) {
  sent += 1;
  const sender = trustClass === "guardian" ? "user-1" : "user-2";
  return handleChannelInbound(
    new Request("http://localhost/channels/inbound", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Gateway-Origin": "test-token",
      },
      body: JSON.stringify({
        sourceChannel: channel,
        interface: channel,
        conversationExternalId: "chat-123",
        externalMessageId: `msg-${sent}`,
        content,
        attachmentIds,
        actorExternalId: sender,
        replyCallbackUrl: `https://gateway.test/deliver/${channel}`,
        sourceMetadata: {
          admissionPolicy: "strangers",
          chatType: "im",
          trustVerdict: {
            trustClass,
            canonicalSenderId: sender,
            contactId: `contact-${sender}`,
            channelId: `channel-${sender}`,
            type: channel,
            address: sender,
            externalChatId: "chat-123",
            status: "active",
            policy: "allow",
            memberDisplayName: "Example User",
            guardianExternalUserId: "user-1",
            guardianDeliveryChatId: "chat-123",
            guardianPrincipalId: "principal-1",
          },
        },
      }),
    }),
  );
}

describe("isStopMessage", () => {
  test.each([
    "stop",
    "Stop",
    "STOP",
    "stop!",
    "Stop.",
    " stop ",
    "/stop",
    "<@U123> stop",
  ])("%p stops", (content) => {
    expect(isStopMessage(content)).toBe(true);
  });

  test.each([
    "",
    "stop using emojis",
    "don't stop",
    "stopped",
    "stop?",
    "the bus stop",
  ])("%p does not", (content) => {
    expect(isStopMessage(content)).toBe(false);
  });
});

describe("stopRunningWork", () => {
  afterEach(clearConversations);

  test("leaves a lock with no turn behind it alone", () => {
    const fake = fakeConversation();
    setConversation("conv", fake.conversation as unknown as Conversation);
    fake.start(null);
    expect(stopRunningWork("conv")).toBe(false);
    expect(fake.aborts).toEqual([]);
  });
});

describe("stops recorded out of order", () => {
  test("the latest one counts", () => {
    const sender = {
      sourceChannel: "telegram",
      trustClass: "guardian",
    } as TrustContext;
    const firstStop = nextArrival();
    const message = nextArrival();
    const secondStop = nextArrival();
    recordStop("out-of-order", sender, secondStop);
    recordStop("out-of-order", sender, firstStop);
    expect(wasStoppedSince("out-of-order", sender, message)).toBe(true);
    expect(wasStoppedSince("out-of-order", sender, nextArrival())).toBe(false);
  });
});

describe("a stop sent from a chat", () => {
  const guardian = {
    sourceChannel: "telegram",
    trustClass: "guardian",
  } as TrustContext;
  let fake: ReturnType<typeof fakeConversation>;
  let conversationId: string;
  /** What each turn was asked, and whether it was stopped before it worked. */
  let turns: Array<{ content: string; stopped: boolean }>;
  /** Runs one turn, for a live message or a retried one. */
  let runTurn: MessageProcessor;
  /** The next turn loses the conversation to other work and is retried. */
  let losesLock: boolean;
  /** What a turn waits for before its message is saved. */
  let saving: Promise<void>;

  /** A chat on this channel with a turn running. */
  const startChat = async (on: typeof channel) => {
    channel = on;
    slackHistory = Promise.resolve();
    saving = Promise.resolve();
    bridgeState.reset();
    for (const table of [
      "channel_inbound_events",
      "conversation_keys",
      "messages",
      "conversations",
      "external_conversation_bindings",
    ]) {
      getDb().run(`DELETE FROM ${table}`);
    }
    clearConversations();
    turns = [];
    fake = fakeConversation(guardian);
    losesLock = false;
    runTurn = async (id, content, options) => {
      conversationId = id;
      if (losesLock) {
        losesLock = false;
        throw new Error(CONVERSATION_BUSY_MESSAGE);
      }
      await saving;
      const messageId = `row-${turns.length}-${sent}`;
      getDb()
        .insert(messages)
        .values({
          id: messageId,
          conversationId: id,
          role: "user",
          content: JSON.stringify([{ type: "text", text: content }]),
          createdAt: Date.now(),
        })
        .run();
      fake.start();
      const { arrival, trustContext } = options!;
      // `processMessage` acts on this; its own tests cover how.
      const stopped = wasStoppedSince(id, trustContext!, arrival!);
      turns.push({ content, stopped });
      fake.finish();
      return { messageId };
    };
    setAdapterProcessMessage(runTurn);
    await text("hello", "guardian");
    await settle();
    setConversation(
      conversationId,
      fake.conversation as unknown as Conversation,
    );
    turns = [];
    fake.start();
  };

  beforeEach(() => startChat("telegram"));
  afterEach(clearConversations);

  test("ends the turn at once and is then answered", async () => {
    await text("Stop", "guardian");
    expect(fake.aborts).toEqual(["user_cancel"]);
    await settle();
    expect(turns).toEqual([{ content: "Stop", stopped: false }]);
  });

  test("an ordinary message still waits for the turn", async () => {
    await text("also buy milk", "guardian");
    await settle();
    expect(fake.aborts).toEqual([]);
    expect(turns).toEqual([]);
  });

  test("keeps earlier waiting messages without working on them", async () => {
    await text("also buy milk", "guardian");
    await text("stop", "guardian");
    await settle();
    expect(turns).toEqual([
      { content: "also buy milk", stopped: true },
      { content: "stop", stopped: false },
    ]);
  });

  test("covers a waiting message that starts before the stop is in line", async () => {
    await startChat("slack");
    await text("also buy milk", "guardian");
    const history = Promise.withResolvers<void>();
    slackHistory = history.promise;
    const stop = text("stop", "guardian");
    await settle();
    expect(turns).toEqual([{ content: "also buy milk", stopped: true }]);
    history.resolve();
    await stop;
    await settle();
    expect(turns.at(-1)).toEqual({ content: "stop", stopped: false });
  });

  test("covers an earlier message that is still loading Slack history", async () => {
    await startChat("slack");
    const history = Promise.withResolvers<void>();
    slackHistory = history.promise;
    const milk = text("also buy milk", "guardian");
    await settle();
    const stop = text("stop", "guardian");
    await settle();
    history.resolve();
    await Promise.all([milk, stop]);
    await settle();
    expect(turns).toEqual([
      { content: "also buy milk", stopped: true },
      { content: "stop", stopped: false },
    ]);
  });

  test("covers an earlier message that is starting but not saved yet", async () => {
    const save = Promise.withResolvers<void>();
    saving = save.promise;
    fake.finish();
    await text("also buy milk", "guardian");
    await settle();
    await text("stop", "guardian");
    save.resolve();
    await settle();
    expect(turns).toEqual([
      { content: "also buy milk", stopped: true },
      { content: "stop", stopped: false },
    ]);
  });

  const retry = async () => {
    getDb().run("UPDATE channel_inbound_events SET retry_after = 0");
    await sweepFailedEvents(runTurn);
  };

  test("covers an earlier message that is waiting for a retry", async () => {
    fake.finish();
    losesLock = true;
    await text("also buy milk", "guardian");
    await settle();
    await text("stop", "guardian");
    await settle();
    await retry();
    expect(turns).toEqual([
      { content: "stop", stopped: false },
      { content: "also buy milk", stopped: true },
    ]);
  });

  test("covers a retried voice message still transcribing at the stop", async () => {
    fake.finish();
    const { id } = await uploadAttachment("memo.ogg", "audio/ogg", "AAAA");
    const transcribed = Promise.withResolvers<void>();
    transcription = transcribed.promise;
    const memo = text("also buy milk", "guardian", [id]);
    await settle();
    await text("stop", "guardian");
    await settle();
    losesLock = true;
    transcribed.resolve();
    await memo;
    await settle();
    await retry();
    expect(turns).toEqual([
      { content: "stop", stopped: false },
      { content: "also buy milk", stopped: true },
    ]);
  });

  test("a retried message sent after the stop is worked on", async () => {
    await text("stop", "guardian");
    await settle();
    losesLock = true;
    await text("buy milk instead", "guardian");
    await settle();
    await retry();
    expect(turns).toEqual([
      { content: "stop", stopped: false },
      { content: "buy milk instead", stopped: false },
    ]);
  });

  test("a message sent after the stop is worked on", async () => {
    await text("stop", "guardian");
    await text("buy milk instead", "guardian");
    await settle();
    expect(turns.map(({ stopped }) => stopped)).toEqual([false, false]);
  });

  test("someone else cannot stop the guardian's turn", async () => {
    await text("stop", "trusted_contact");
    await settle();
    expect(fake.aborts).toEqual([]);
    expect(turns).toEqual([]);
  });
});
