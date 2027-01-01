import { beforeEach, describe, expect, test } from "bun:test";

import type { ToolContext } from "../../../../tools/types.js";
import { run } from "./open-system-settings.js";

let sentMessages: Array<{ type: string; [key: string]: unknown }> = [];

function makeContext(): ToolContext {
  return {
    workingDir: "/tmp",
    conversationId: "conv-xyz",
    trustClass: "guardian",
    sendToClient: (message) => {
      sentMessages.push(message);
    },
  };
}

describe("open_system_settings tool", () => {
  beforeEach(() => {
    sentMessages = [];
  });

  test("opens macOS speech recognition settings", async () => {
    const result = await run({ pane: "speech_recognition" }, makeContext());

    expect(result.isError).toBe(false);
    expect(sentMessages).toEqual([
      {
        type: "open_url",
        url: "x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition",
        conversationId: "conv-xyz",
      },
    ]);
  });
});
