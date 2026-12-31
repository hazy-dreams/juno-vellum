/**
 * A `proactive` mode schedule from its due time to the user's iMessage chat, with
 * only the model and the send faked: the user gets one message, it is all that
 * is saved, and a message from the user makes the run start over.
 */
import { afterEach, expect, mock, spyOn, test } from "bun:test";

import {
  installIpcMock,
  mockIpcResponse,
} from "./helpers/gateway-classify-mock.js";
import { setConfig } from "./helpers/set-config.js";

installIpcMock();
mockIpcResponse("classify_risk", {
  risk: "low",
  reason: "test tool",
  matchType: "registry",
  scopeOptions: [],
});
mockIpcResponse("get_global_thresholds", {
  interactive: "low",
  autonomous: "low",
  headless: "low",
});
setConfig("memory", { enabled: false });

const guardianDeliveryReader =
  await import("../contacts/guardian-delivery-reader.js");
mock.module("../contacts/guardian-delivery-reader.js", () => ({
  ...guardianDeliveryReader,
  getGuardianDelivery: async () => [{ externalChatId: "chat-1" }],
}));

import { Conversation } from "../daemon/conversation.js";
import {
  deleteConversation,
  setConversation,
} from "../daemon/conversation-registry.js";
import { INTERNAL_GUARDIAN_TRUST_CONTEXT } from "../daemon/trust-context.js";
import { trackWaitingChannelTurn } from "../daemon/waiting-channel-turns.js";
import { RiskLevel } from "../permissions/types.js";
import {
  createConversation,
  getMessages,
} from "../persistence/conversation-crud.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { upsertBinding } from "../persistence/external-conversation-store.js";
import * as gatewayClient from "../runtime/gateway-client.js";
import { createSchedule } from "../schedule/schedule-store.js";
import { runDueSchedulesOnce } from "../schedule/scheduler.js";
import { registerTool } from "../tools/registry.js";
import {
  createMockProvider,
  textResponse,
  toolUseResponse,
} from "./helpers/mock-provider.js";

await initializeDb();

let onCheckMail = (): void => {};
registerTool({
  name: "check_mail",
  description: "test tool",
  category: "test",
  defaultRiskLevel: RiskLevel.Low,
  input_schema: { type: "object", properties: {} },
  execute: async () => {
    onCheckMail();
    return { content: "one new email", isError: false };
  },
});

let conversation: Conversation;
const sent: Array<string | undefined> = [];
const deliverSpy = spyOn(
  gatewayClient,
  "deliverChannelReply",
).mockImplementation(async (_callbackUrl, payload) => {
  sent.push(payload.text);
  return { ok: true, ts: `sent-${sent.length}` };
});

afterEach(() => {
  deliverSpy.mockRestore();
  deleteConversation(conversation.conversationId);
  conversation.dispose();
});

test("the user gets one message, after their own is answered", async () => {
  const { id } = createConversation("main");
  upsertBinding({
    conversationId: id,
    sourceChannel: "imessage",
    externalChatId: "chat-1",
  });
  const { provider, calls } = createMockProvider([
    toolUseResponse("call-1", "check_mail", {}),
    toolUseResponse("call-2", "check_mail", {}),
    textResponse("Morning! You have one new email."),
  ]);
  conversation = new Conversation(id, provider, "system", () => {}, "/tmp", {
    maxTokens: 4096,
  });
  conversation.setTrustContext(INTERNAL_GUARDIAN_TRUST_CONTEXT);
  setConversation(id, conversation);
  const job = await createSchedule({
    name: "Morning briefing",
    message: "Check my email and brief me.",
    mode: "proactive",
    expression: "0 9 * * *",
    syntax: "cron",
  });
  getDb().run(`UPDATE cron_jobs SET next_run_at = 1 WHERE id = '${job.id}'`);

  let userIsAnswered = (): void => {};
  onCheckMail = () => {
    userIsAnswered = trackWaitingChannelTurn(id, {
      trust: INTERNAL_GUARDIAN_TRUST_CONTEXT,
      isSenderMessage: true,
    });
  };
  expect(await runDueSchedulesOnce()).toMatchObject({ skipped: 1 });
  expect(calls).toHaveLength(1);
  expect(getMessages(id)).toEqual([]);

  expect(await runDueSchedulesOnce()).toMatchObject({ claimed: 0 });

  userIsAnswered();
  onCheckMail = () => {};
  expect(await runDueSchedulesOnce()).toMatchObject({ completed: 1 });

  expect(JSON.stringify(calls.at(-1)!.messages)).toContain("one new email");
  expect(sent).toEqual(["Morning! You have one new email."]);
  const saved = getMessages(id);
  expect(saved.map(({ role }) => role)).toEqual(["assistant"]);
  expect(JSON.stringify(saved[0]!.content)).toContain(
    "Morning! You have one new email.",
  );
  expect(conversation.getMessages()).toHaveLength(1);
  expect(await runDueSchedulesOnce()).toMatchObject({ claimed: 0 });
});
