import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { getDataDir } from "../../../util/platform.js";
import type { Message } from "../../types.js";
import {
  deleteOpenAISession,
  findPlace,
  forkOpenAISession,
  heldOpenAISession,
  OpenAISession,
  readMarks,
  seenMark,
  type SessionMark,
  withMark,
} from "./state.js";

const user = (text: string): Message => ({
  role: "user",
  content: [{ type: "text", text }],
});
const assistant = (text: string): Message => ({
  role: "assistant",
  content: [{ type: "text", text }],
});

/** Four finished turns. */
const history = [1, 2, 3, 4].flatMap((turn) => [
  user(`question ${turn}`),
  assistant(`answer ${turn}`),
]);
const upTo = (turn: number) => history.slice(0, turn * 2 - 1);

function mark(turn: number, turnOpen = false): SessionMark {
  return {
    ...seenMark(upTo(turn)),
    replied: true,
    turnOpen,
    contextTokens: turn * 100,
    record: crypto.randomUUID(),
    recordBytes: turn * 10,
  };
}
const marks = [1, 2, 3, 4].map((turn) => mark(turn));

const recordsDir = join(getDataDir(), "openai-sessions");
const recordOf = (directory: string) =>
  join(recordsDir, `${readMarks(directory).at(-1)!.record}.jsonl`);

let directory: string;

/** Saves the four turns as a session, one item each. */
function saveSession(): void {
  for (const turn of [1, 2, 3, 4]) {
    const { session } = OpenAISession.open(directory, upTo(turn));
    session.add([{ type: `turn ${turn}` }]);
    session.mark(upTo(turn), {
      replied: true,
      turnOpen: false,
      contextTokens: turn * 100,
    });
  }
}

/** What a session holds when opened with `messages`. */
function opened(messages: Message[], from = directory) {
  const { session, unseen } = OpenAISession.open(from, messages);
  return { items: session.items.map(({ type }) => type), unseen };
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "openai-state-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
  rmSync(recordsDir, { recursive: true, force: true });
});

describe("findPlace", () => {
  test("asks only for what follows the latest turn", () => {
    expect(findPlace([...history, user("next")], marks)).toEqual({
      unseen: [user("next")],
      marks,
    });
  });

  test("rewinds to the last turn history still has", () => {
    expect(findPlace([...history.slice(0, 4), user("instead")], marks)).toEqual(
      { unseen: [user("instead")], marks: marks.slice(0, 2) },
    );
  });

  test("finds nothing in a different history", () => {
    expect(findPlace([user("elsewhere")], marks)).toBeUndefined();
  });

  test("holds a session compacted after its last reply", () => {
    const compacted = { ...mark(4), ...seenMark(history), replied: false };
    expect(
      findPlace([...history, user("next")], withMark(marks, compacted)),
    ).toEqual({ unseen: [user("next")], marks: [...marks, compacted] });
  });
});

describe("withMark", () => {
  test("replaces the mark of a turn that was still open", () => {
    const next = mark(4);
    expect(withMark([...marks.slice(0, 2), mark(3, true)], next)).toEqual([
      ...marks.slice(0, 2),
      next,
    ]);
  });

  test("forgets turns too old to rewind to", () => {
    let kept: SessionMark[] = [];
    for (let turn = 1; turn <= 30; turn++) {
      kept = withMark(kept, {
        ...mark(1),
        ...seenMark([user(`turn ${turn}`)]),
        contextTokens: turn,
      });
    }
    expect(kept).toHaveLength(20);
    expect(kept.at(-1)!.contextTokens).toBe(30);
  });
});

describe("the saved session", () => {
  beforeEach(saveSession);

  test("continues where it stopped, without what was never marked", () => {
    appendFileSync(recordOf(directory), '{"type":"unmarked"}\n{"type":"hal');

    expect(opened([...history, user("next")])).toEqual({
      items: ["turn 1", "turn 2", "turn 3", "turn 4"],
      unseen: [user("next")],
    });
    expect(readFileSync(recordOf(directory), "utf8")).not.toContain("unmarked");
  });

  test("goes back to the turn history still has", () => {
    expect(opened([...history.slice(0, 4), user("instead")])).toEqual({
      items: ["turn 1", "turn 2"],
      unseen: [user("instead")],
    });
    expect(readMarks(directory)).toHaveLength(2);
  });

  test("goes back past a replacement of everything in it", () => {
    const { session } = OpenAISession.open(directory, history);
    session.replace([{ type: "recap" }]);
    session.mark(history, {
      replied: false,
      turnOpen: false,
      contextTokens: 1,
    });
    expect(readdirSync(recordsDir)).toHaveLength(2);
    expect(opened([...history, user("next")]).items).toEqual(["recap"]);

    expect(opened([...history.slice(0, 6), user("instead")]).items).toEqual([
      "turn 1",
      "turn 2",
      "turn 3",
    ]);
    expect(readdirSync(recordsDir)).toHaveLength(1);
  });

  test.each([
    ["its marks can't be read", () => join(directory, ".openai-session.json")],
    ["its record is cut short", () => recordOf(directory)],
  ])("starts over when %s", (_, file) => {
    expect(heldOpenAISession(directory, history)).toBeDefined();
    writeFileSync(file(), "{}");

    expect(heldOpenAISession(directory, history)).toBeUndefined();
    expect(opened(history)).toEqual({ items: [], unseen: history });
  });

  test.each([
    { type: "message", role: "user", content: { text: "not a list" } },
    { type: "function_call_output", call_id: "call_a", output: 1 },
    { type: "function_call" },
  ])("starts over when it holds a malformed item: %j", (item) => {
    const { session } = OpenAISession.open(directory, history);
    session.add([item as never]);
    session.mark(history, {
      replied: false,
      turnOpen: false,
      contextTokens: 1,
    });

    expect(opened(history)).toEqual({ items: [], unseen: history });
  });

  test("is deleted along with its record", () => {
    deleteOpenAISession(directory);
    expect(readdirSync(recordsDir)).toEqual([]);
    expect(readMarks(directory)).toEqual([]);
  });

  test("gives a fork a copy that goes its own way", () => {
    const fork = join(directory, "fork");
    forkOpenAISession(directory, fork);

    const { session } = OpenAISession.open(fork, history);
    session.add([{ type: "aside" }]);
    session.mark(history, {
      replied: false,
      turnOpen: false,
      contextTokens: 1,
    });
    deleteOpenAISession(directory);

    expect(opened(history, fork).items).toEqual([
      "turn 1",
      "turn 2",
      "turn 3",
      "turn 4",
      "aside",
    ]);
  });

  test("is not copied when the source has none", () => {
    const fork = join(directory, "fork");
    forkOpenAISession(join(directory, "empty"), fork);
    expect(existsSync(fork)).toBe(false);
  });
});
