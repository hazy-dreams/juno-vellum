/** Runs chats against a stand-in for OpenAI's endpoint. */
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";

import { type AgentEvent, AgentLoop } from "../../../agent/loop.js";
import { ProviderError } from "../../../util/errors.js";
import { getDataDir } from "../../../util/platform.js";
import {
  type ContentBlock,
  ContextOverflowError,
  type Message,
  type ProviderEvent,
  type SendMessageOptions,
  type ToolDefinition,
} from "../../types.js";
import { OpenAIResponsesProvider } from "../responses-provider.js";
import { OpenAISessionProvider } from "./provider.js";
import {
  deleteOpenAISession,
  forkOpenAISession,
  heldOpenAISession,
  readMarks,
} from "./state.js";

const MODEL = "gpt-6.3-astra";

interface WireItem {
  type: string;
  role?: string;
  call_id?: string;
  name?: string;
  output?: string;
  encrypted_content?: string;
  content?: Array<{ text?: string; image_url?: string }>;
}

interface WireRequest {
  model: string;
  instructions: string;
  input: WireItem[];
  tools: Array<{ type: string; name?: string }>;
  reasoning?: { effort?: string; summary?: string };
}

type Reply =
  | {
      items: Array<Record<string, unknown>>;
      tokens?: number;
      endTurn?: boolean;
    }
  | { status: number; code: string }
  | { failed: string }
  | { hang: true }
  | { cutOff: true };

let requests: WireRequest[] = [];
let replies: Reply[] = [];
let recaps: string[] = [];

function events(list: Array<Record<string, unknown>>): string {
  return list
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
}

const openai = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  fetch: async (request) => {
    const body = (await request.json()) as WireRequest;
    requests.push(body);
    const id = `resp_${requests.length}`;
    const reply: Reply = body.input.some((i) => i.type === "compaction_trigger")
      ? {
          items: [
            {
              type: "compaction",
              id: "cmp_1",
              encrypted_content: recaps.shift() ?? "RECAP",
            },
          ],
          tokens: 50,
        }
      : (replies.shift() ?? { items: [say(`reply ${requests.length}`)] });
    if ("status" in reply) {
      return Response.json(
        { error: { message: reply.code, code: reply.code } },
        { status: reply.status },
      );
    }
    if ("hang" in reply) {
      return new Response(
        new ReadableStream({
          start: (controller) =>
            controller.enqueue(
              new TextEncoder().encode(
                events([
                  { type: "response.created", response: { id } },
                  { type: "response.output_text.delta", delta: "half a" },
                ]),
              ),
            ),
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    const list: Array<Record<string, unknown>> = [
      { type: "response.created", response: { id } },
    ];
    if ("cutOff" in reply) {
      list.push({ type: "response.output_text.delta", delta: "half a" });
    } else if ("failed" in reply) {
      list.push({
        type: "response.failed",
        response: { id, error: { code: reply.failed, message: reply.failed } },
      });
    } else {
      const total = reply.tokens ?? 1_000;
      for (const item of reply.items) {
        list.push({ type: "response.output_item.added", item });
        const text = (item as unknown as WireItem).content?.[0]?.text;
        if (text) {
          list.push({ type: "response.output_text.delta", delta: text });
        }
        if (item.type === "function_call") {
          list.push({
            type: "response.function_call_arguments.done",
            item_id: item.id,
            arguments: item.arguments,
          });
        }
        list.push({ type: "response.output_item.done", item });
      }
      list.push({
        type: "response.completed",
        response: {
          id,
          model: body.model,
          status: "completed",
          ...(reply.endTurn === undefined ? {} : { end_turn: reply.endTurn }),
          usage: {
            input_tokens: total - 10,
            input_tokens_details: { cached_tokens: 7 },
            output_tokens: 10,
            output_tokens_details: { reasoning_tokens: 5 },
            total_tokens: total,
          },
        },
      });
    }
    return new Response(events(list), {
      headers: { "content-type": "text/event-stream" },
    });
  },
});

let nextId = 0;

function say(text: string): Record<string, unknown> {
  return {
    type: "message",
    id: `msg_${++nextId}`,
    role: "assistant",
    content: [{ type: "output_text", text }],
  };
}

function think(encrypted: string): Record<string, unknown> {
  return {
    type: "reasoning",
    id: `rs_${++nextId}`,
    summary: [],
    encrypted_content: encrypted,
  };
}

function useTool(callId: string, name: string): Record<string, unknown> {
  return {
    type: "function_call",
    id: `fc_${++nextId}`,
    call_id: callId,
    name,
    arguments: '{"path":"a"}',
  };
}

function user(...content: Array<string | ContentBlock>): Message {
  return {
    role: "user",
    content: content.map((block) =>
      typeof block === "string" ? { type: "text", text: block } : block,
    ),
  };
}

function toolResult(id: string, content: string): ContentBlock {
  return { type: "tool_result", tool_use_id: id, content };
}

const image: ContentBlock = {
  type: "image",
  source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
};

function tool(name: string): ToolDefinition {
  return {
    name,
    description: `The ${name} tool`,
    input_schema: { type: "object", properties: { path: { type: "string" } } },
  };
}

/** The transcript text and tool traffic a request carried, in order. */
function seenBy({ input }: WireRequest): string[] {
  return input.map((item) => {
    if (item.type === "message") {
      return (item.content ?? [])
        .map(({ text, image_url }) => text ?? image_url ?? "")
        .join("|");
    }
    if (item.type === "function_call") {
      return `call ${item.name} ${item.call_id}`;
    }
    if (item.type === "function_call_output") {
      return `output ${item.call_id} ${item.output}`;
    }
    return `${item.type} ${item.encrypted_content ?? ""}`.trim();
  });
}

const directory = mkdtempSync(join(tmpdir(), "openai-session-"));
const tools = [tool("file_read"), tool("mcp__calendar-app__add.event")];

function newProvider(
  options: { useNativeWebSearch?: boolean } = {},
): OpenAISessionProvider {
  return new OpenAISessionProvider(
    new OpenAIResponsesProvider("test-key", MODEL, {
      baseURL: `http://127.0.0.1:${openai.port}`,
      ...options,
    }),
  );
}

const provider = newProvider();
const recordsDir = join(getDataDir(), "openai-sessions");

async function send(
  messages: Message[],
  options: SendMessageOptions = {},
  session: { directory?: string; compact?: true; maxInputTokens?: number } = {},
) {
  return provider.sendMessage(messages, {
    systemPrompt: "You are the assistant.",
    tools,
    ...options,
    config: {
      effort: "high",
      ...options.config,
      openaiSession: { directory, maxInputTokens: 200_000, ...session },
    },
  });
}

beforeEach(() => {
  requests = [];
  replies = [];
  recaps = [];
});

afterEach(() => {
  deleteOpenAISession(directory);
});

afterAll(async () => {
  await openai.stop(true);
  rmSync(directory, { recursive: true, force: true });
});

describe("an OpenAI chat", () => {
  test("sends only Vellum's prompt and tools, and streams the reply", async () => {
    const seen: ProviderEvent[] = [];
    const reply = await send([user("hello")], {
      onEvent: (event) => seen.push(event),
    });

    expect(reply.content).toEqual([{ type: "text", text: "reply 1" }]);
    expect(reply.fromOwnSession).toBe(true);
    expect(reply.usage).toMatchObject({
      inputTokens: 990,
      outputTokens: 10,
      cacheReadInputTokens: 7,
      reasoningTokens: 5,
    });
    expect(seen).toContainEqual({ type: "text_delta", text: "reply 1" });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.instructions).toBe("You are the assistant.");
    expect(requests[0]!.tools.map(({ name }) => name)).toEqual(
      tools.map(({ name }) => name),
    );
    expect(requests[0]!.reasoning).toEqual({ effort: "high", summary: "auto" });
    expect(seenBy(requests[0]!)).toEqual(["hello"]);
  });

  test("keeps reasoning across tools and turns while sending only what is new", async () => {
    replies = [
      {
        items: [
          think("R1"),
          useTool("call_a", "file_read"),
          useTool("call_b", "mcp__calendar-app__add.event"),
        ],
      },
      { items: [think("R2"), say("done")] },
    ];
    const history = [user("note", "do it")];
    const asked = await send(history);
    expect(asked.content).toEqual([
      {
        type: "tool_use",
        id: "call_a",
        name: "file_read",
        input: { path: "a" },
      },
      {
        type: "tool_use",
        id: "call_b",
        name: "mcp__calendar-app__add.event",
        input: { path: "a" },
      },
    ]);

    history.push(
      { role: "assistant", content: asked.content },
      user(
        toolResult("call_b", "OUT-B"),
        toolResult("call_a", "OUT-A"),
        "a message sent mid-turn",
      ),
    );
    const done = await send(history);
    expect(seenBy(requests[1]!)).toEqual([
      "note|do it",
      "reasoning R1",
      "call file_read call_a",
      "call mcp__calendar-app__add.event call_b",
      "output call_b OUT-B",
      "output call_a OUT-A",
      "a message sent mid-turn",
    ]);

    // Vellum redraws its own notes in messages it already sent.
    history[0] = user("do it");
    history.push({ role: "assistant", content: done.content }, user("next"));
    await send(history, { systemPrompt: "A changed prompt." });
    expect(seenBy(requests[2]!).slice(0, 7)).toEqual(seenBy(requests[1]!));
    expect(seenBy(requests[2]!).slice(7)).toEqual([
      "reasoning R2",
      "done",
      "next",
    ]);
    expect(requests[2]!.instructions).toBe("A changed prompt.");
  });

  test("keeps the searches OpenAI ran itself", async () => {
    const search = {
      type: "web_search_call",
      id: "ws_1",
      status: "completed",
      action: { type: "search", query: "weather" },
    };
    replies = [{ items: [search, say("sunny")] }];
    const searching = newProvider({ useNativeWebSearch: true });
    const options = {
      tools: [...tools, tool("web_search")],
      config: { openaiSession: { directory, maxInputTokens: 200_000 } },
    };
    const history = [user("weather?")];
    const reply = await searching.sendMessage(history, options);
    expect(reply.content.map(({ type }) => type)).toEqual([
      "server_tool_use",
      "web_search_tool_result",
      "text",
    ]);
    expect(requests[0]!.tools.map(({ type }) => type)).toEqual([
      "function",
      "function",
      "web_search_preview",
    ]);

    history.push({ role: "assistant", content: reply.content }, user("thanks"));
    await searching.sendMessage(history, options);
    expect(requests[1]!.input.map(({ type }) => type)).toEqual([
      "message",
      "web_search_call",
      "message",
      "message",
    ]);
    expect(requests[1]!.input[1]).toMatchObject({ action: search.action });
  });

  test("answers calls the conversation no longer has results for", async () => {
    replies = [
      {
        items: [useTool("call_a", "file_read"), useTool("call_b", "file_read")],
      },
    ];
    const history = [user("do it")];
    const asked = await send(history);
    history.push(
      { role: "assistant", content: asked.content },
      user(toolResult("call_b", "OUT-B"), "go on"),
    );
    await send(history);
    expect(seenBy(requests[1]!).slice(3)).toEqual([
      "output call_a aborted",
      "output call_b OUT-B",
      "go on",
    ]);
  });

  test("starts over from history when the session's record is gone", async () => {
    const first = await send([user("one")]);
    const history = [
      user("one"),
      { role: "assistant" as const, content: first.content },
      user("two"),
    ];
    expect(heldOpenAISession(directory, history)).toBeDefined();
    rmSync(recordsDir, { recursive: true });
    expect(heldOpenAISession(directory, history)).toBeUndefined();
    await send(history);
    expect(seenBy(requests[1]!)).toEqual(["one", "reply 1", "two"]);
  });

  test("picks up replies another model gave in between", async () => {
    const first = await send([user("one")]);
    await send([
      user("one"),
      { role: "assistant", content: first.content },
      user("two"),
      {
        role: "assistant",
        content: [{ type: "text", text: "from elsewhere" }],
      },
      user("three"),
    ]);
    expect(seenBy(requests[1]!)).toEqual([
      "one",
      "reply 1",
      "two",
      "from elsewhere",
      "three",
    ]);
  });

  test("rewinds past messages the conversation dropped", async () => {
    const first = await send([user("one")]);
    const settled: Message[] = [
      user("one"),
      { role: "assistant", content: first.content },
    ];
    await send([...settled, user("two")]);
    // The reply to "two" is asked for again.
    await send([...settled, user("two")]);
    expect(seenBy(requests[2]!)).toEqual(["one", "reply 1", "two"]);
    // Then "two" is replaced altogether.
    await send([...settled, user("instead")]);
    expect(seenBy(requests[3]!)).toEqual(["one", "reply 1", "instead"]);
  });

  test("keeps going when the model asks to continue its own turn", async () => {
    replies = [
      { items: [say("first half")], endTurn: false },
      { items: [say("second half")] },
    ];
    const reply = await send([user("go")]);
    expect(reply.content).toEqual([
      { type: "text", text: "first half" },
      { type: "text", text: "second half" },
    ]);
    expect(reply.usage.outputTokens).toBe(20);
  });

  test("retries a failed call without sending anything twice", async () => {
    replies = [{ failed: "server_error" }];
    await expect(send([user("hello")])).rejects.toMatchObject({
      statusCode: 500,
    });
    await send([user("hello")]);
    expect(seenBy(requests[1]!)).toEqual(["hello"]);
  });

  test("forgets a session OpenAI will not take again", async () => {
    for (const [status, code] of [
      [400, "context_length_exceeded"],
      [404, "item_not_found"],
    ] as const) {
      replies = [{ status, code }];
      await expect(send([user("hello")])).rejects.toThrow(code);
      expect(readMarks(directory)).toEqual([]);
    }
  });

  test("stops mid-reply and carries on with what the person saw", async () => {
    replies = [{ hang: true }];
    const stop = new AbortController();
    const started = performance.now();
    await expect(
      send([user("hello")], {
        signal: stop.signal,
        onEvent: ({ type }) => {
          if (type === "text_delta") {
            stop.abort();
          }
        },
      }),
    ).rejects.toThrow();
    expect(performance.now() - started).toBeLessThan(2_000);
    await send([
      user("hello"),
      { role: "assistant", content: [{ type: "text", text: "half a" }] },
      user("actually"),
    ]);
    expect(seenBy(requests[1]!)).toEqual(["hello", "half a", "actually"]);
  });

  test("compacts itself between tool calls once the limit is near", async () => {
    replies = [{ items: [useTool("call_a", "file_read")], tokens: 19_000 }];
    const history = [user("do it")];
    const seen: ProviderEvent[] = [];
    const small = { maxInputTokens: 20_000 };
    const asked = await send(history, {}, small);
    history.push(
      { role: "assistant", content: asked.content },
      user(toolResult("call_a", "OUT-A")),
    );
    const reply = await send(
      history,
      { onEvent: (event) => seen.push(event) },
      small,
    );
    expect(reply.content).toEqual([{ type: "text", text: "reply 3" }]);
    expect(seen.filter(({ type }) => type.startsWith("context_"))).toEqual([
      { type: "context_compacting" },
      {
        type: "context_compacted",
        response: expect.objectContaining({
          usage: expect.objectContaining({ inputTokens: 40, outputTokens: 10 }),
        }),
      },
    ]);
    expect(seenBy(requests[2]!)).toEqual(["do it", "compaction RECAP"]);
  });

  test("compacts on request and continues from the smaller session", async () => {
    const first = await send([user("one")], {}, {});
    const history: Message[] = [
      user("one"),
      { role: "assistant", content: first.content },
    ];
    await send(history, {}, { compact: true });
    expect(requests).toHaveLength(2);
    expect(heldOpenAISession(directory, history)!.contextTokens).toBeLessThan(
      1_000,
    );
    await send([...history, user("two")]);
    expect(seenBy(requests[2]!)).toEqual(["one", "compaction RECAP", "two"]);
  });

  test("lets a fork go on from its source's session", async () => {
    const fork = mkdtempSync(join(tmpdir(), "openai-fork-"));
    const first = await send([user("one")]);
    const history: Message[] = [
      user("one"),
      { role: "assistant", content: first.content },
    ];
    await send(history, {}, { compact: true });
    forkOpenAISession(directory, fork);
    try {
      expect(heldOpenAISession(fork, history)).toBeDefined();
      await send([...history, user("aside")], {}, { directory: fork });
      await send([...history, user("two")]);
      await send(
        [...history, user("aside"), user("more")],
        {},
        { directory: fork },
      );
      expect(requests.slice(2).map(seenBy)).toEqual([
        ["one", "compaction RECAP", "aside"],
        ["one", "compaction RECAP", "two"],
        ["one", "compaction RECAP", "aside", "reply 3", "more"],
      ]);
    } finally {
      deleteOpenAISession(fork);
      rmSync(fork, { recursive: true, force: true });
    }
  });

  test("sends the newest user messages with the recap, up to a limit", async () => {
    recaps = ["RECAP-1", "RECAP-2"];
    const early = "early ".repeat(10_000);
    const late = "late ".repeat(45_000);
    const first = await send([user(early)]);
    const history: Message[] = [
      user(early),
      { role: "assistant", content: first.content },
    ];
    await send(history, {}, { compact: true });
    history.push(user("image:", image), user(late));
    const second = await send(history);
    history.push({ role: "assistant", content: second.content });
    await send(history, {}, { compact: true });
    await send([...history, user("next")]);

    const [shortened, pictured, kept, ...rest] = seenBy(requests.at(-1)!);
    expect(shortened).toMatch(/^early .*…\d+ tokens truncated….*early $/);
    expect(shortened!.length).toBeLessThan(early.length);
    expect(pictured).toStartWith("image:|data:image/png");
    expect(kept).toBe(late);
    expect(rest).toEqual(["compaction RECAP-2", "next"]);
  });

  test("shortens tool output a recap has no room for", async () => {
    replies = [
      {
        items: [useTool("call_a", "file_read"), useTool("call_b", "file_read")],
        tokens: 15_000,
      },
    ];
    const history = [user("do it")];
    const small = { maxInputTokens: 20_000 };
    const asked = await send(history, {}, small);
    history.push(
      { role: "assistant", content: asked.content },
      user(
        toolResult("call_a", "OUT-A"),
        toolResult("call_b", "long ".repeat(10_000)),
      ),
    );
    await send(history, {}, small);
    expect(seenBy(requests[1]!).slice(3)).toEqual([
      "output call_a OUT-A",
      "output call_b Output exceeded the available model context and was truncated",
      "compaction_trigger",
    ]);
  });

  test("keeps only records it can still go back to", async () => {
    const history = [user("one")];
    for (let turn = 1; turn <= 25; turn++) {
      const reply = await send(history);
      history.push({ role: "assistant", content: reply.content });
      await send(history, {}, { compact: true });
      history.push(user(`turn ${turn}`));
    }
    expect(readMarks(directory)).toHaveLength(20);
    expect(readdirSync(recordsDir).length).toBeLessThanOrEqual(20);
    deleteOpenAISession(directory);
    expect(readdirSync(recordsDir)).toEqual([]);
  });

  test("raises a reply that ends early, and asks again for it", async () => {
    replies = [{ cutOff: true }];
    await expect(send([user("hello")])).rejects.toThrow("cut off");
    await send([user("hello")]);
    expect(seenBy(requests[1]!)).toEqual(["hello"]);
  });

  test("lets only the owner read its record", async () => {
    await send([user("hello")]);
    const [record] = readdirSync(recordsDir);
    expect(statSync(join(recordsDir, record!)).mode & 0o777).toBe(0o600);
  });
});

describe("Vellum's agent loop", () => {
  test("runs every tool itself and records the session's compaction", async () => {
    replies = [
      { items: [useTool("call_a", "file_read")], tokens: 19_000 },
      { items: [say("all done")] },
    ];
    const ran: string[] = [];
    const seen: AgentEvent[] = [];
    const { history } = await new AgentLoop({
      provider: newProvider(),
      systemPrompt: "You are the assistant.",
      conversationId: "conversation-openai",
      tools,
      toolExecutor: async (name) => {
        ran.push(name);
        return { content: "OUT-A", isError: false };
      },
      resolveConversationDir: () => directory,
    }).run({
      requestId: "request-openai",
      messages: [user("do it")],
      callSite: "mainAgent",
      modelProfileKey: "chatgpt",
      trust: { sourceChannel: "vellum", trustClass: "guardian" },
      resolveContextWindow: () => ({
        provider: "chatgpt",
        maxInputTokens: 20_000,
        overflowRecovery: { enabled: true, safetyMarginRatio: 0.05 },
        harness: "openai",
      }),
      onEvent: (event) => {
        seen.push(event);
      },
    });

    expect(ran).toEqual(["file_read"]);
    expect(requests).toHaveLength(3);
    // The session goes on from its compaction, and Vellum keeps every turn.
    expect(seenBy(requests[2]!)).toEqual(["do it", "compaction RECAP"]);
    expect(history.map(({ role }) => role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(history.at(-1)!.content).toEqual([
      { type: "text", text: "all done" },
    ]);
    const kinds = seen.flatMap(({ type }) =>
      ["usage", "context_compacting", "compaction_completed"].includes(type)
        ? [type]
        : [],
    );
    expect(kinds).toEqual([
      "usage",
      "context_compacting",
      "usage",
      "compaction_completed",
      "usage",
    ]);
    expect(
      seen.flatMap((event) =>
        event.type === "usage" ? [event.estimatedInputTokens] : [],
      ),
    ).toEqual([undefined, undefined, undefined]);
  });
});

test.each([
  ["context_length_exceeded", ContextOverflowError, 400],
  ["rate_limit_exceeded", ProviderError, 429],
  ["server_error", ProviderError, 500],
] as const)(
  "a reply that fails with %s raises it",
  async (failed, kind, status) => {
    replies = [{ failed }];
    const error = await provider
      .sendMessage([user("title?")])
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(kind);
    expect(error).toMatchObject({ statusCode: status });
  },
);

test("calls that belong to no conversation go straight to the endpoint", async () => {
  const reply = await provider.sendMessage([user("title this")]);
  expect(reply.fromOwnSession).toBeUndefined();
  expect(readMarks(directory)).toEqual([]);
});
