import { throwIfCancelled } from "../../../../tools/shared/abort.js";
import type {
  ToolContext,
  ToolExecutionResult,
} from "../../../../tools/types.js";

const PANES = {
  microphone: {
    label: "Microphone privacy",
    url: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  },
  speech_recognition: {
    label: "Speech Recognition privacy",
    url: "x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition",
  },
} as const;

type PaneName = keyof typeof PANES;

const VALID_PANES = Object.keys(PANES) as PaneName[];

export async function run(
  input: Record<string, unknown>,
  context: ToolContext,
): Promise<ToolExecutionResult> {
  const pane = input.pane as string;
  if (!VALID_PANES.includes(pane as PaneName)) {
    return {
      content: `Error: unknown pane "${pane}". Valid panes: ${VALID_PANES.join(
        ", ",
      )}`,
      isError: true,
    };
  }

  const meta = PANES[pane as PaneName];

  throwIfCancelled(context);

  if (context.sendToClient) {
    context.sendToClient({
      type: "open_url",
      url: meta.url,
      conversationId: context.conversationId,
    });
  }

  return {
    content: `Opened System Settings to ${meta.label}. Please enable Vellum Assistant.`,
    isError: false,
  };
}
