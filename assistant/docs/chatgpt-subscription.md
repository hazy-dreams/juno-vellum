# ChatGPT subscription and OpenAI key runtime

A chat with an OpenAI model is a session of OpenAI's own items. With a ChatGPT
subscription it goes to the endpoint the Codex app uses, with an API key to
OpenAI's public API. Both run the same code. The session is the source of truth
for what the model sees. Vellum keeps its full transcript for the interface,
search, memory and switching models.

The session exists because the transcript can't rebuild two things only OpenAI
can read: the model's encrypted reasoning, and the recap it writes of its own
context. Sending both back gives a chat what it would have in Codex, without
running Codex.

## Boundaries

- `providers/openai/session/` wraps OpenAI's connections as a `Provider`, so
  `agent/loop.ts` drives every turn the same way as for any other model.
  - `provider.ts` runs one model call: add what is new, compact if needed, ask,
    save the reply.
  - `state.ts` stores the session and finds where it and history part ways.
  - `compaction.ts` holds Codex's rules for making a session smaller.
- `providers/openai/responses-provider.ts` builds and sends every request, in a
  session or not. In a session it also asks for encrypted reasoning. Everything
  that differs between a key and a subscription is decided there: the address, a
  few headers, and fields only the public API takes.

With a key, models before GPT-5.6 get back only the reasoning of the current
turn. That is OpenAI's default for them.

Titles, memory selection, summaries and other calls that belong to no
conversation have no session.

## Sending only what is new

A session is an ordered list of items: what the model was sent, and what it
replied, unchanged. They are appended to a record in `<data dir>/openai-sessions`.
The records hold the conversation, but no login and no system prompt.

`.openai-session.json` in the conversation directory marks the points the session
shares with Vellum's history. A mark is a hash of the last message the model was
sent, where it sat, and how long the record was then. Nothing in a record counts
until a mark covers it, so an interrupted write is cut off on the next call.

On the next call Vellum finds the newest mark still in its history and adds what
follows it. Changes to earlier messages, such as redrawn notes, are not sent
again.

- **Dropped messages**, such as a retried reply, take the session back to the
  newest mark that still matches, by cutting the record there. Marks cover the
  last 20 finished turns.
- **A missing session**, or one with no matching mark, is replaced by a new one
  that starts from Vellum's history.
- **Forks** get a copy of the session.
- **Deleting a conversation** deletes its records.

## Compaction

`contextWindow.maxInputTokens` on the profile is the session's context window.
The settings screen allows up to the limit ChatGPT's live model list gives for
that model, or Vellum's model catalog with a key. A session is compacted at 90%
of it, including between tool calls, and on request by `/compact` and idle
compaction.

The model writes the recap itself, encrypted, in answer to a
`compaction_trigger` item. The session then goes on from the newest user
messages, word for word up to 64,000 tokens, followed by the recap. Tool output
at the end that doesn't fit into the request for a recap is left out of it. These
are Codex's own rules. OpenAI
[documents the request](https://developers.openai.com/api/docs/guides/compaction)
for the public API only, so compare with Codex's source
(`core/src/compact_remote_v2.rs`) if the ChatGPT endpoint starts refusing it.

Vellum's transcript keeps every message. Vellum records the compaction and its
usage, and removes its own notes from the history so the next turn sends them
again. A compaction during a background wake is not recorded, so notes return
when they next change.

Vellum's compactor stays out while a session holds the conversation. It runs
when:

- the chat switches to a model that doesn't come from OpenAI itself, Claude
  included, and the transcript is over that model's budget
- a long chat moves to an OpenAI model and has to fit into its first request
- the person picks "summarize up to here"

Each of these replaces history, so the session is deleted and the next one
starts from the summary. The summary is always written by the model the chat is
on now. A transcript longer than the summarizing model's window
is summarized in parts, oldest first (`condenseHistoryToBudget` in
`context/compactor.ts`).

Memory passes read a fork of the chat. When the chat is too long for the memory
model, they run once more on the chat's own profile, where the copied session
fits.

## Failures and usage

Errors from the endpoint reach Vellum's normal handling, including its retries. A
stopped or failed reply is not saved in the session; Vellum adds what the person
saw of it on the next message. A request the endpoint refuses as too long or
invalid drops the session, and the next one starts from Vellum's history.

Token, cached-token and reasoning counts come from the endpoint's own reply, for
compactions too. They measure the session rather than Vellum's transcript, so
they do not train Vellum's token estimator.
