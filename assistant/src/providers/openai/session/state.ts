import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  truncateSync,
} from "node:fs";
import { join } from "node:path";

import { z } from "zod";

import {
  blockPositions,
  findLastSeen,
  HashSchema,
  splitAfterLastSeen,
} from "../../../agent/session-anchor.js";
import { safeStatSync, writeTextFileAtomicSync } from "../../../util/fs.js";
import { getDataDir } from "../../../util/platform.js";
import type { Message } from "../../types.js";
import type { ResponsesInputItem } from "../responses-provider.js";

/**
 * A conversation's session is the list of items the model was sent and replied
 * with, which Vellum's own history can't rebuild: it lacks the model's
 * encrypted reasoning and compactions. Items are only ever appended to a
 * record, one per line, and a compaction starts a new record. The conversation
 * directory holds the marks: points history and the session have in common.
 */

const STATE_FILENAME = ".openai-session.json";

/** How many finished turns a session can be rewound by. */
const MAX_MARKS = 20;

const MarkSchema = z.object({
  /** The blocks of the last message the model was sent, in order. */
  seen: z.array(HashSchema),
  /** Where the last of those blocks sat in history. */
  seenPosition: z.number().int().nonnegative(),
  /** The model answered that message, so it also has the reply after it. */
  replied: z.boolean(),
  /** More of this turn is to come: a reply, or results of its tool calls. */
  turnOpen: z.boolean(),
  /** Size of the session's context at this point. */
  contextTokens: z.number().int().nonnegative(),
  /** The record that holds the session at this point, and how much of it. */
  record: z.uuid(),
  recordBytes: z.number().int().nonnegative(),
});

const StateSchema = z.object({
  version: z.literal(1),
  /** Oldest first. */
  marks: z.array(MarkSchema).min(1),
});

/** The items whose contents Vellum reads, rather than only sends again. */
const ReadItemSchema = z.discriminatedUnion("type", [
  z.looseObject({
    type: z.literal("message"),
    role: z.string(),
    content: z.array(z.looseObject({ text: z.string().optional() })),
  }),
  z.looseObject({ type: z.literal("function_call"), call_id: z.string() }),
  z.looseObject({
    type: z.literal("function_call_output"),
    call_id: z.string(),
    output: z.string(),
  }),
]);

const READ_TYPES = new Set(
  ReadItemSchema.options.map(({ shape }) => shape.type.value as string),
);

const ItemSchema = z.union([
  ReadItemSchema,
  z.looseObject({ type: z.string().refine((type) => !READ_TYPES.has(type)) }),
]);

export type SessionMark = z.infer<typeof MarkSchema>;

function statePath(directory: string): string {
  return join(directory, STATE_FILENAME);
}

function recordsDir(): string {
  return join(getDataDir(), "openai-sessions");
}

function recordPath(record: string): string {
  return join(recordsDir(), `${record}.jsonl`);
}

/** The marks of the conversation's saved session, or none without one. */
export function readMarks(directory: string): SessionMark[] {
  try {
    const raw: unknown = JSON.parse(readFileSync(statePath(directory), "utf8"));
    return StateSchema.parse(raw).marks;
  } catch {
    return [];
  }
}

/** Saves the marks, then deletes records none of them needs any more. */
function writeMarks(directory: string, marks: SessionMark[]): void {
  const previous = readMarks(directory);
  mkdirSync(directory, { recursive: true });
  writeTextFileAtomicSync(
    statePath(directory),
    JSON.stringify({ version: 1, marks }),
  );
  deleteRecords(previous, marks);
}

function deleteRecords(marks: SessionMark[], keep: SessionMark[] = []): void {
  const kept = new Set(keep.map(({ record }) => record));
  for (const { record } of marks) {
    if (!kept.has(record)) {
      rmSync(recordPath(record), { force: true });
    }
  }
}

function readItems({
  record,
  recordBytes,
}: SessionMark): ResponsesInputItem[] | undefined {
  try {
    const bytes = readFileSync(recordPath(record));
    if (bytes.length < recordBytes) {
      return undefined;
    }
    return bytes
      .toString("utf8", 0, recordBytes)
      .split("\n")
      .filter(Boolean)
      .map((line) => ItemSchema.parse(JSON.parse(line)));
  } catch {
    return undefined;
  }
}

/** Forgets the conversation's session. */
export function deleteOpenAISession(directory: string): void {
  const marks = readMarks(directory);
  rmSync(statePath(directory), { force: true });
  deleteRecords(marks);
}

/** Deletes the records of every conversation's session. */
export function deleteAllOpenAISessions(): void {
  rmSync(recordsDir(), { recursive: true, force: true });
}

/** Gives a fork of a conversation its own copy of the session. */
export function forkOpenAISession(from: string, to: string): void {
  const marks = readMarks(from);
  if (marks.length === 0) {
    return;
  }
  const copies = new Map<string, string>();
  for (const { record } of marks) {
    if (!copies.has(record)) {
      const copy = randomUUID();
      copyFileSync(recordPath(record), recordPath(copy));
      copies.set(record, copy);
    }
  }
  writeMarks(
    to,
    marks.map((mark) => ({ ...mark, record: copies.get(mark.record)! })),
  );
}

/** The conversation's session, open for one model call. */
export class OpenAISession {
  private constructor(
    private readonly directory: string,
    private marks: SessionMark[],
    private record: string,
    private recordBytes: number,
    /** Everything the model has in its context, in order. */
    private contents: ResponsesInputItem[],
  ) {}

  /**
   * Opens the saved session where it and `messages` part ways, with the
   * messages it has yet to be given. Starts over when they share no past.
   */
  static open(
    directory: string,
    messages: Message[],
  ): { session: OpenAISession; unseen: Message[] } {
    const saved = readMarks(directory);
    const place = findPlace(messages, saved);
    const mark = place?.marks.at(-1);
    const items = mark && readItems(mark);
    if (!place || !mark || !items) {
      deleteOpenAISession(directory);
      return {
        session: new OpenAISession(directory, [], randomUUID(), 0, []),
        unseen: messages,
      };
    }
    if (place.marks.length < saved.length) {
      // Goes first, so no mark is left pointing past what it describes.
      writeMarks(directory, place.marks);
    }
    truncateSync(recordPath(mark.record), mark.recordBytes);
    return {
      session: new OpenAISession(
        directory,
        place.marks,
        mark.record,
        mark.recordBytes,
        items,
      ),
      unseen: place.unseen,
    };
  }

  get items(): readonly ResponsesInputItem[] {
    return this.contents;
  }

  get contextTokens(): number {
    return this.marks.at(-1)?.contextTokens ?? 0;
  }

  /** Adds items to the session. They count once `mark` is saved. */
  add(items: readonly ResponsesInputItem[]): void {
    const lines = items.map((item) => `${JSON.stringify(item)}\n`).join("");
    mkdirSync(recordsDir(), { recursive: true, mode: 0o700 });
    appendFileSync(recordPath(this.record), lines, { mode: 0o600 });
    this.recordBytes += Buffer.byteLength(lines);
    this.contents = [...this.contents, ...items];
  }

  /** Goes on from `items` alone. They count once `mark` is saved. */
  replace(items: readonly ResponsesInputItem[]): void {
    this.record = randomUUID();
    this.recordBytes = 0;
    this.contents = [];
    this.add(items);
  }

  /** Saves the session as holding everything in `messages`. */
  mark(
    messages: Message[],
    progress: Pick<SessionMark, "replied" | "turnOpen" | "contextTokens">,
  ): void {
    this.marks = withMark(this.marks, {
      ...seenMark(messages),
      ...progress,
      record: this.record,
      recordBytes: this.recordBytes,
    });
    writeMarks(this.directory, this.marks);
  }
}

/** Marks everything in `messages` as sent to the model. */
export function seenMark(
  messages: Message[],
): Pick<SessionMark, "seen" | "seenPosition"> {
  const positions = blockPositions(messages);
  let last = positions.length - 1;
  while (last >= 0 && !positions[last]!.anchor) {
    last--;
  }
  const seen = positions
    .slice(0, last + 1)
    .filter(({ message }) => message === positions[last]?.message)
    .flatMap(({ anchor }) => anchor ?? []);
  return { seen, seenPosition: Math.max(0, last) };
}

/**
 * Adds the session's newest mark. Only finished turns are kept before it, so
 * one turn with many tool calls doesn't push earlier turns out of reach.
 */
export function withMark(
  marks: SessionMark[],
  mark: SessionMark,
): SessionMark[] {
  return [
    ...marks.filter(
      ({ turnOpen, seen, seenPosition }) =>
        !turnOpen &&
        (seenPosition !== mark.seenPosition ||
          seen.at(-1) !== mark.seen.at(-1)),
    ),
    mark,
  ].slice(-MAX_MARKS);
}

/**
 * The messages after `mark`, or undefined when history no longer matches it.
 * Vellum can redraw or drop its own notes in a message after sending it, so
 * when the last block is gone, any other block of an answered message still
 * marks the place.
 */
function messagesAfter(
  messages: Message[],
  { seen, seenPosition, replied }: SessionMark,
): Message[] | undefined {
  const anchors = replied ? [...seen].reverse() : seen.slice(-1);
  for (const lastSeen of anchors) {
    const mark = { lastSeen, lastSeenPosition: seenPosition };
    const place = findLastSeen(messages, mark);
    if (!place) {
      continue;
    }
    const tail =
      lastSeen === seen.at(-1)
        ? splitAfterLastSeen(messages, mark)![1]
        : messages.slice(place.message + 1);
    if (!replied) {
      return tail;
    }
    const reply = messages[place.message + 1];
    if (reply?.role === "assistant") {
      return tail.filter((message) => message !== reply);
    }
    // With neither the reply nor anything after it, the reply was discarded.
    return tail.length > 0 ? tail : undefined;
  }
  return undefined;
}

interface SessionPlace {
  /** The messages the session has not been given. */
  unseen: Message[];
  /** Marks up to the one history still matches. */
  marks: SessionMark[];
}

/** Where `messages` and the session part ways, if they share a past. */
export function findPlace(
  messages: Message[],
  marks: SessionMark[],
): SessionPlace | undefined {
  for (let index = marks.length - 1; index >= 0; index--) {
    const unseen = messagesAfter(messages, marks[index]!);
    if (unseen) {
      return { unseen, marks: marks.slice(0, index + 1) };
    }
  }
  return undefined;
}

/** The conversation's session, when it already holds `messages`' past. */
export function heldOpenAISession(
  directory: string | null,
  messages: Message[],
): { contextTokens: number } | undefined {
  const mark =
    directory === null
      ? undefined
      : findPlace(messages, readMarks(directory))?.marks.at(-1);
  const size = mark && safeStatSync(recordPath(mark.record))?.size;
  return size !== undefined && size >= mark!.recordBytes ? mark : undefined;
}
