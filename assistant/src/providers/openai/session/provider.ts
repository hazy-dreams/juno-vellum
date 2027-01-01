import { estimateMessagesTokens } from "../../../context/token-estimator.js";
import { ProviderError } from "../../../util/errors.js";
import {
  ContextOverflowError,
  type Message,
  type Provider,
  type ProviderResponse,
  type SendMessageConfig,
  type SendMessageOptions,
} from "../../types.js";
import type {
  OpenAIResponsesProvider,
  ResponsesInputItem,
  ResponsesReply,
} from "../responses-provider.js";
import {
  compactionRequest,
  keptMessages,
  needsCompaction,
} from "./compaction.js";
import { deleteOpenAISession, OpenAISession } from "./state.js";

/**
 * OpenAI's models, by API key or ChatGPT subscription, keeping each
 * conversation in a session of its own: the model gets its encrypted reasoning
 * back, and compacts its own context. Calls that belong to no conversation go
 * straight to the endpoint.
 */
export class OpenAISessionProvider implements Provider {
  readonly name: string;
  readonly supportsNativeWebSearch: boolean;

  constructor(private readonly direct: OpenAIResponsesProvider) {
    this.name = direct.name;
    this.supportsNativeWebSearch = direct.supportsNativeWebSearch;
  }

  async sendMessage(
    messages: Message[],
    options: SendMessageOptions = {},
  ): Promise<ProviderResponse> {
    const { openaiSession, ...config } = options.config ?? {};
    if (!openaiSession) {
      return this.direct.sendMessage(messages, { ...options, config });
    }
    try {
      const response = await this.sendInSession(messages, openaiSession, {
        ...options,
        config,
      });
      return { ...response, fromOwnSession: true };
    } catch (error) {
      if (
        error instanceof ContextOverflowError ||
        (error instanceof ProviderError &&
          (error.statusCode === 400 || error.statusCode === 404))
      ) {
        // OpenAI will not take this session again, but may take history. A 404
        // can mean it no longer knows one of the session's items.
        deleteOpenAISession(openaiSession.directory);
      }
      throw error;
    }
  }

  private async sendInSession(
    messages: Message[],
    {
      directory,
      maxInputTokens,
      compact,
    }: NonNullable<SendMessageConfig["openaiSession"]>,
    options: SendMessageOptions,
  ): Promise<ProviderResponse> {
    const { session, unseen } = OpenAISession.open(directory, messages);
    let contextTokens = session.contextTokens + estimateMessagesTokens(unseen);
    session.add(await this.newItems(session.items, unseen));
    session.mark(messages, { replied: false, turnOpen: true, contextTokens });

    if (compact || needsCompaction(contextTokens, maxInputTokens)) {
      const { response, items, tokens } = await this.compact(
        compactionRequest(session.items, contextTokens, maxInputTokens),
        options,
      );
      contextTokens = tokens;
      session.replace(items);
      session.mark(messages, {
        replied: false,
        turnOpen: !compact,
        contextTokens,
      });
      if (compact) {
        return response;
      }
    }

    const replies = await this.ask(session.items, options);
    const items = replies.flatMap((reply) => reply.items);
    const { usage } = replies.at(-1)!.response;
    session.add(items);
    session.mark(messages, {
      replied: true,
      turnOpen: items.some(({ type }) => type === "function_call"),
      contextTokens: usage.inputTokens + usage.outputTokens,
    });
    return joinReplies(replies.map(({ response }) => response));
  }

  /** `unseen` as items, after which every tool call in the session has a result. */
  private async newItems(
    items: readonly ResponsesInputItem[],
    unseen: Message[],
  ): Promise<ResponsesInputItem[]> {
    const unanswered = unansweredCalls(items);
    const added = await this.direct.toResponsesInput(unseen, {
      priorCallIds: unanswered,
    });
    const answered = new Set(
      added.flatMap(({ type, call_id }) =>
        type === "function_call_output" ? [call_id] : [],
      ),
    );
    const aborted = unanswered
      .filter((callId) => !answered.has(callId))
      .map((callId) => ({
        type: "function_call_output",
        call_id: callId,
        output: "aborted",
      }));
    return [...aborted, ...added];
  }

  /** Asks until the model is done, as it can stop only to be asked again. */
  private async ask(
    items: readonly ResponsesInputItem[],
    options: SendMessageOptions,
  ): Promise<ResponsesReply[]> {
    const replies: ResponsesReply[] = [];
    let reply: ResponsesReply;
    do {
      reply = await this.send(
        [...items, ...replies.flatMap((earlier) => earlier.items)],
        options,
      );
      replies.push(reply);
    } while (reply.continues && unansweredCalls(reply.items).length === 0);
    return replies;
  }

  private async compact(
    request: ResponsesInputItem[],
    options: SendMessageOptions,
  ): Promise<{
    response: ProviderResponse;
    items: ResponsesInputItem[];
    tokens: number;
  }> {
    options.onEvent?.({ type: "context_compacting" });
    const { response, items } = await this.send(request, {
      ...options,
      onEvent: undefined,
    });
    const recap = items.find(({ type }) => type === "compaction");
    if (!recap) {
      throw new ProviderError("The model returned no compaction", this.name);
    }
    options.onEvent?.({ type: "context_compacted", response });
    const { messages, tokens } = keptMessages(request);
    return {
      response,
      items: [...messages, recap],
      tokens: tokens + response.usage.outputTokens,
    };
  }

  private async send(
    items: readonly ResponsesInputItem[],
    options: SendMessageOptions,
  ): Promise<ResponsesReply> {
    const reply = await this.direct.sendInput(items, options, {
      inSession: true,
    });
    if (!reply.response.rawResponse) {
      throw new ProviderError("The model's reply was cut off", this.name);
    }
    return reply;
  }
}

function unansweredCalls(items: readonly ResponsesInputItem[]): string[] {
  const calls = new Set<string>();
  for (const { type, call_id } of items) {
    if (type === "function_call" && call_id) {
      calls.add(call_id);
    } else if (type === "function_call_output" && call_id) {
      calls.delete(call_id);
    }
  }
  return [...calls];
}

function joinReplies(replies: ProviderResponse[]): ProviderResponse {
  return replies.reduce((first, next) => {
    const sum = (key: keyof ProviderResponse["usage"]) =>
      (first.usage[key] ?? 0) + (next.usage[key] ?? 0);
    return {
      ...next,
      content: [...first.content, ...next.content],
      usage: {
        inputTokens: sum("inputTokens"),
        outputTokens: sum("outputTokens"),
        cacheCreationInputTokens: sum("cacheCreationInputTokens"),
        cacheReadInputTokens: sum("cacheReadInputTokens"),
        reasoningTokens: sum("reasoningTokens"),
      },
    };
  });
}
