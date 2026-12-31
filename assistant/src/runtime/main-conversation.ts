/**
 * Work the assistant does on its own in the main conversation, with its full
 * history: heartbeats, and schedules in `proactive` mode. The user sees nothing but
 * the last message, if there is one.
 */
import { getConfig } from "../config/loader.js";
import { getGuardianDelivery } from "../contacts/guardian-delivery-reader.js";
import { formatTurnTimestamp } from "../daemon/date-context.js";
import { INTERNAL_GUARDIAN_TRUST_CONTEXT } from "../daemon/trust-context.js";
import { getRecordedConversationToolSurface } from "../persistence/conversation-plugin-facade.js";
import { getBindingByChannelChat } from "../persistence/external-conversation-store.js";
import {
  wakeAgentForOpportunity,
  type WakeOptions,
  type WakeResult,
} from "./agent-wake.js";

const MAIN_CHANNEL = "imessage";

const REPLY_RULE =
  "Only your last message here is sent. To say nothing, reply with only <no_response/>. " +
  "Do the work yourself before that message: helpers and background commands report back after this run is over.";

/** The conversation the user's own iMessage chat is in, if they have one. */
export async function findMainConversationId(): Promise<string | null> {
  const guardians = await getGuardianDelivery({ channelTypes: [MAIN_CHANNEL] });
  const chatId = guardians?.find(
    (guardian) => guardian.externalChatId,
  )?.externalChatId;
  return chatId
    ? (getBindingByChannelChat(MAIN_CHANNEL, chatId)?.conversationId ?? null)
    : null;
}

/**
 * Limits are enforced when a tool is called, so the request still starts with the
 * tools and system prompt of the user's own turns and reads their prompt cache.
 */
async function limitTools(
  conversationId: string,
  { tools, scripts }: { tools: string[]; scripts: string[] },
): Promise<Partial<WakeOptions>> {
  const surface = await getRecordedConversationToolSurface(conversationId);
  return {
    allowedTools: tools,
    allowedScripts: scripts,
    toolGateMode: "execution",
    delegateIndependentTasks: surface?.delegateIndependentTasks ?? undefined,
  };
}

/**
 * Follow `instructions` in the main conversation, then speak up or stay quiet.
 * With `permissions`, every other tool call is refused.
 */
export async function wakeMainConversation(
  options: {
    instructions: string;
    permissions?: { tools: string[]; scripts: string[] } | null;
  } & Pick<
    WakeOptions,
    | "conversationId"
    | "source"
    | "signal"
    | "saveOnlyReply"
    | "skipIfBusy"
    | "cronRunId"
  >,
): Promise<WakeResult> {
  const { instructions, permissions, ...wake } = options;
  const { userTimezone, detectedTimezone } = getConfig().ui;
  const now = formatTurnTimestamp({
    configuredUserTimeZone: userTimezone,
    detectedTimezone,
  });
  return wakeAgentForOpportunity({
    ...wake,
    ...(permissions && (await limitTools(options.conversationId, permissions))),
    hint: `${instructions}\n\nIt is ${now}. ${REPLY_RULE}`,
    hintRole: "user",
    suppressWakeSurface: true,
    discardUnlessReply: true,
    clientless: true,
    trustContext: INTERNAL_GUARDIAN_TRUST_CONTEXT,
  });
}
