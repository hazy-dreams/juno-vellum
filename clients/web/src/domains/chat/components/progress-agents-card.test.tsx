/**
 * Which of the two agents controls shows an agent: the one above the composer
 * or the one in the transcript. Rendered together, as the app mounts them.
 */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

// Exit animations never finish in the test DOM, which would leave a control
// that has gone in the tree.
mock.module("@/domains/chat/components/side-control-presence", () => ({
  SideControlPresence: ({ children }: { children: React.ReactNode }) =>
    children,
}));

const { ProgressAgentsCard } =
  await import("@/domains/chat/components/progress-agents-card");
const { SubagentSpawnGroup } =
  await import("@/domains/chat/components/subagent-inline-progress-card/subagent-spawn-group");
const { usePinnedAgentsStore } =
  await import("@/domains/chat/pinned-agents-store");
const { useSubagentStore } = await import("@/domains/chat/subagent-store");
const { useViewerStore } = await import("@/stores/viewer-store");

const CONVERSATION_ID = "conv-1";
const store = useSubagentStore.getState;

function spawn(subagentId: string, status: "running" | "completed"): void {
  store().spawnSubagent({
    subagentId,
    label: subagentId,
    objective: "",
    status,
    parentConversationId: CONVERSATION_ID,
    timestamp: 1,
  });
}

function renderBoth(subagentIds: string[]) {
  return render(
    <>
      <SubagentSpawnGroup subagentIds={subagentIds} />
      <ProgressAgentsCard conversationId={CONVERSATION_ID} />
    </>,
  );
}

const isPinned = () => screen.queryByTestId("progress-agents-toggle") !== null;
const isInTranscript = () =>
  screen.queryByTestId("subagent-spawn-group-trigger") !== null;

beforeEach(() => {
  store().reset();
  usePinnedAgentsStore.setState({ held: new Set(), shown: new Set() });
});

afterEach(cleanup);

describe("pinned agents", () => {
  test("a running agent is above the composer only", () => {
    spawn("sa-1", "running");
    renderBoth(["sa-1"]);
    expect(isPinned()).toBe(true);
    expect(isInTranscript()).toBe(false);
  });

  test("a finished agent stays until released, then is in the transcript only", () => {
    spawn("sa-1", "running");
    renderBoth(["sa-1"]);

    act(() =>
      store().changeStatus({ subagentId: "sa-1", status: "completed" }),
    );
    expect(isPinned()).toBe(true);
    expect(isInTranscript()).toBe(false);

    act(() => usePinnedAgentsStore.getState().releaseFinished(CONVERSATION_ID));
    expect(isPinned()).toBe(false);
    expect(isInTranscript()).toBe(true);
  });

  test("releasing leaves running agents and other conversations alone", () => {
    spawn("sa-1", "running");
    renderBoth(["sa-1"]);

    act(() => usePinnedAgentsStore.getState().releaseFinished(CONVERSATION_ID));
    act(() =>
      store().changeStatus({ subagentId: "sa-1", status: "completed" }),
    );
    act(() => usePinnedAgentsStore.getState().releaseFinished("conv-other"));
    expect(isPinned()).toBe(true);
  });

  test("an agent already finished when it loaded starts in the transcript", () => {
    spawn("sa-1", "completed");
    renderBoth(["sa-1"]);
    expect(isPinned()).toBe(false);
    expect(isInTranscript()).toBe(true);
  });

  test("the transcript shows agents when nothing is mounted above the composer", () => {
    spawn("sa-1", "running");
    render(<SubagentSpawnGroup subagentIds={["sa-1"]} />);
    expect(isInTranscript()).toBe(true);
  });

  test("several agents share the pinned control and part ways as they finish", () => {
    spawn("sa-1", "running");
    spawn("sa-2", "running");
    spawn("sa-3", "running");
    renderBoth(["sa-1", "sa-2", "sa-3"]);
    const counts = (testId: string) =>
      screen.getByTestId(testId).getAttribute("aria-label");
    expect(counts("progress-agents-toggle")).toBe(
      "Agents: 3 running, none finished",
    );
    expect(isInTranscript()).toBe(false);

    act(() =>
      store().changeStatus({ subagentId: "sa-2", status: "completed" }),
    );
    expect(counts("progress-agents-toggle")).toBe(
      "Agents: 2 running, 1 finished",
    );
    expect(isInTranscript()).toBe(false);

    act(() => usePinnedAgentsStore.getState().releaseFinished(CONVERSATION_ID));
    expect(counts("progress-agents-toggle")).toBe(
      "Agents: 2 running, none finished",
    );
    expect(counts("subagent-spawn-group-trigger")).toBe(
      "Agents: none running, 1 finished",
    );
  });

  test("the list has every agent and opens the one that was picked", () => {
    const originalOpen = useViewerStore.getState().openSubagentDetail;
    const opened: string[] = [];
    useViewerStore.setState({
      openSubagentDetail: (id) => {
        opened.push(id);
      },
    });
    try {
      for (const id of ["sa-1", "sa-2", "sa-3", "sa-4", "sa-5"]) {
        spawn(id, "running");
      }
      renderBoth([]);
      fireEvent.click(screen.getByTestId("progress-agents-toggle"));
      expect(screen.getAllByTestId(/^progress-agent-sa-\d$/)).toHaveLength(5);

      const row = screen.getByTestId("progress-agent-sa-4");
      fireEvent.click(row.querySelector("button") ?? row);
      expect(opened).toEqual(["sa-4"]);
    } finally {
      useViewerStore.setState({ openSubagentDetail: originalOpen });
    }
  });
});
