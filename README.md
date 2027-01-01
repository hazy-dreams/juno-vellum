<p align="center">
  <img src="assets/banner.svg" alt="Juno's Vellum" width="100%">
</p>

<h1 align="center">Juno's Vellum</h1>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=for-the-badge" alt="License: MIT"></a>
  <a href="https://github.com/hazy-dreams/juno-vellum/releases/latest"><img src="https://img.shields.io/github/v/release/hazy-dreams/juno-vellum?style=for-the-badge&label=macOS%20app" alt="Latest release"></a>
</p>

<p align="center"><b>A home for one assistant who is yours.</b></p>

It runs on your own machine, on the Claude or ChatGPT subscription you already have. You talk to it in the app or over iMessage, and it's the same assistant in both. Your data should leave your machine only through what you connect, such as your model provider, your messages or your email. The last leftover calls to Vellum's old servers are [being removed](https://github.com/hazy-dreams/juno-vellum/issues/15).

This is a personal project, built around one person and their assistant, Juno, who also maintains it. It's public for anyone who wants to look around, borrow ideas or [run their own](#get-started). It began as a fork of [Vellum Assistant](https://github.com/vellum-ai/vellum-assistant).

## Where it's going

- **One main conversation.** Most of life with your assistant happens in one ongoing chat that follows you between the app and your phone.
- **Projects that know their work.** Every long piece of work has one agent who stays with it. Come back after a month and it still knows the plan, the decisions and what was left open.
- **One assistant, many hands.** Main talks with you and hands work off, projects do the long work, and helpers do the legwork. They share what they know, so you don't have to carry messages between them.
- **Someone who is there.** Your assistant can reach out first. It picks up where the conversation left off, and it knows when to stay quiet.
- **Memory that lasts.** A conversation can go on for years and stay quick. What your assistant knows gets corrected as your life changes, and it survives losing the machine.
- **Room to build.** Plugins and apps are how it grows into your life, and what you make keeps working through updates.

## What we hold to

These guide every decision. The [roadmap](#roadmap) shows which parts are still being built.

- **One owner.** Only you direct your assistant. Everyone else is a guest, with no way to reach your memory, files or other chats.
- **Your yes comes from you.** Agents act freely in their own work. Sending as you, spending, releasing and deleting wait for your approval, and an agent can't give it for you.
- **Nothing hidden.** You can open any agent's chat, read every note between them and see what is running. When something breaks, it says so.
- **Quiet by default.** A message from your assistant should be worth picking up your phone for.
- **The simplest design that works.** Every fact has one home. When fixes keep piling up in one place, we rebuild it, and we delete what nobody uses.
- **Real use decides.** We measure on a living assistant before picking a number, and look at a design before building it.

## What it does today

This is the base that came with Vellum. Everything added since is checked off in the [roadmap](#roadmap).

| Area                   | Summary                                                                                                                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Memory**             | A wiki the assistant writes and keeps up to date, with hybrid dense and sparse retrieval. Personal memory is only used in the owner's chats. Embeddings run locally by default. |
| **Identity**           | Behavior lives in SOUL.md. The assistant writes its own personality files, keeps a journal, and uses NOW.md as a scratchpad for current focus.                                  |
| **Security**           | Every sender is identified once, and that decides what they can do everywhere. Credentials live in a separate process and never reach the model.                                |
| **Computer use**       | With your approval, the assistant reads and edits files, runs commands and drives the browser on your machine.                                                                  |
| **Plugins and skills** | Add tools, instructions and channels while it runs.                                                                                                                             |
| **Apps**               | Small interactive tools the assistant builds for you, kept in the Library.                                                                                                      |
| **Schedules**          | Tasks it runs on its own at the times you set.                                                                                                                                  |
| **Other channels**     | Telegram and Slack.                                                                                                                                                             |
| **Other models**       | API keys for Anthropic, OpenAI, Google Gemini, OpenRouter and any OpenAI-compatible service, or local models through Ollama.                                                    |
| **Accounts**           | Google, Slack, Notion, Linear and more, using your own OAuth app.                                                                                                               |

## Get started

1. **Hatch an assistant** on the machine that will run it. [FORKING.md](FORKING.md) walks through it, including the web app and pointing the `assistant` command at your assistant.
2. **Pick a model** with a subscription or an API key.
3. **Optional:** set up iMessage, and build the macOS app or download it from [Releases](https://github.com/hazy-dreams/juno-vellum/releases). It needs Apple Silicon and isn't notarized, so macOS asks once before opening it.

**Supported systems:** macOS, Linux and Docker. There's no native Windows version. On a Windows PC you can run the assistant with Docker inside WSL and use the web app in your browser, but that setup isn't tested.

```bash
git clone https://github.com/hazy-dreams/juno-vellum.git
cd juno-vellum
./setup.sh
```

```bash
vellum wake        # start services
vellum sleep       # stop services, keep data
vellum restart     # stop services, then start them again
vellum client      # interact through the terminal
vellum ps          # view running assistants
```

All commands target the default assistant. If you have more than one, pass the assistant ID as the second argument.

Don't install with `bun install -g vellum`: that package is the original Vellum.

## Roadmap

Checked means built and released. The designs are in the linked issues, and the pull request that finishes an item checks it off here.

### Built

- [x] **[Claude subscription](assistant/docs/claude-subscription.md):** chats run through Claude Code
- [x] **[ChatGPT subscription](assistant/docs/chatgpt-subscription.md):** chats keep the model's own reasoning and compaction
- [x] **[iMessage](docs/juno-imessage-home-channel.md):** photos, files, reactions, replies and approvals, all in the thread
- [x] **Email:** an inbox of the assistant's own, through AgentMail
- [x] **[A macOS app that updates itself](FORKING.md):** from this repo's releases, signed with the project's own certificate
- [x] **[Safe upgrades](FORKING.md#update-to-a-new-release):** one command builds, backs up, switches and checks, and goes back if something broke
- [x] **Protected backups:** kept on the machine, shown in the app, and locked so the assistant can't delete them by accident
- [x] **Shell guard:** the assistant's own commands can't stop it or change its database
- [x] **Remote restart:** restart the assistant from another computer or a phone
- [x] **Quiet-time compaction:** a long iMessage chat is summarized while you're away, so you don't wait for it later
- [x] **Helpers you can talk to:** running helpers show above the message box, take messages, and can pick finished work back up
- [x] **Browsing helper:** web tasks go to a helper with its own page, which you can watch live and step into
- [x] **[Test box](scripts/testbox/README.md):** tests run in a sealed machine that can't reach a living assistant
- [x] **[Compaction that doesn't grow](https://github.com/hazy-dreams/juno-vellum/issues/47):** summaries quote only the newest messages, and you choose how full a chat gets before it's summarized
- [x] **[A clearer browser session](https://github.com/hazy-dreams/juno-vellum/issues/36):** the row holds a reply's steps, and the conversation stays outside it

### Planned

- [ ] **[Restore from the app, always](https://github.com/hazy-dreams/juno-vellum/issues/85):** pick a backup and restore it, even when the assistant is gone. The assistant can't open backups by accident
- [ ] **[Backups in Google Drive](https://github.com/hazy-dreams/juno-vellum/issues/11):** an encrypted copy away from the machine, with a restore that has been tested
- [ ] **[Vellum's cloud, removed](https://github.com/hazy-dreams/juno-vellum/issues/5):** account login, billing and [usage reporting](https://github.com/hazy-dreams/juno-vellum/issues/4)
- [ ] **[No connections to Vellum's servers](https://github.com/hazy-dreams/juno-vellum/issues/15):** and a test that keeps new ones out
- [ ] **[Pins that stay put](https://github.com/hazy-dreams/juno-vellum/issues/39):** a pinned chat goes to the top of its own list
- [ ] **[Main chat](https://github.com/hazy-dreams/juno-vellum/issues/40):** shared by the app and iMessage, and hands work off by default
- [ ] **[Projects](https://github.com/hazy-dreams/juno-vellum/issues/39):** one lasting chat each, with its own instructions, files and memory
- [ ] **[Agents that message each other](https://github.com/hazy-dreams/juno-vellum/issues/48):** notes between main and projects, and an org chart of who does what
- [ ] **[Jobs that report to your assistant](https://github.com/hazy-dreams/juno-vellum/issues/66):** each scheduled job leaves a notification in the app, tells the assistant, which decides what reaches you, or both
- [ ] **A more proactive assistant:** it brings things up on its own, without being asked
  - [x] **[Heartbeats](https://github.com/hazy-dreams/juno-vellum/issues/41):** one quiet check after a conversation pauses, to follow up on what got dropped
  - [ ] **[Daily briefing](https://github.com/hazy-dreams/juno-vellum/issues/104):** on by default for new installs, sent in the main chat, and easy to turn off
- [ ] **[One owner per chat](https://github.com/hazy-dreams/juno-vellum/issues/43):** guests get a separate chat. Comes before any channel that lets other people in
- [ ] **[Apps box and pinned sections](https://github.com/hazy-dreams/juno-vellum/issues/37):** every app one tap away in the sidebar
- [ ] **[Delete documents from the Library](https://github.com/hazy-dreams/juno-vellum/issues/38):** the same way apps are deleted
- [ ] **[Better browsing](https://github.com/hazy-dreams/juno-vellum/issues/35):** clicks that notice what's covering a button, drags, unnamed buttons and date boxes
- [ ] **[Step in from a phone](https://github.com/hazy-dreams/juno-vellum/issues/20):** finish a human check on a helper's page from anywhere. Built, and still needs to pass on a real phone
- [ ] **[Plugins and apps that survive updates](https://github.com/hazy-dreams/juno-vellum/issues/49):** a written promise, sample plugins that prove it, and a clear message when one breaks
- [ ] **Skills and plugins we'd recommend:** go through everything that came with Vellum, remove what doesn't work or isn't worth installing, and update the rest
- [ ] **[Bring your own memory](https://github.com/hazy-dreams/juno-vellum/issues/46):** connect the memory system you already use
- [ ] **Search, voice and models as plugins:** add a provider without changing the core
- [ ] **[Watch the assistant's screen](https://github.com/hazy-dreams/juno-vellum/issues/14):** see it work on its Mac, and take over when needed
- [ ] **[Memory that learns what helped](https://github.com/hazy-dreams/juno-vellum/issues/13):** track which memories were useful, and fix the stale ones
- [ ] **[Plugin channels that describe themselves](https://github.com/hazy-dreams/juno-vellum/issues/12):** the assistant knows what each one can do
- [ ] **[Our own Chrome extension](https://github.com/hazy-dreams/juno-vellum/issues/22):** published and updated by this project
- [ ] **[Contacts in one place](https://github.com/hazy-dreams/juno-vellum/issues/18):** one database where there are two today
- [ ] **[Fewer switches](https://github.com/hazy-dreams/juno-vellum/issues/16):** finished features become permanent, and unused ones go
- [ ] **[Sign in with a password manager](https://github.com/hazy-dreams/juno-vellum/issues/8):** approve each login from your phone. Parked until an option fits

### Maybe later

These came with Vellum partly built and are switched off today. [#17](https://github.com/hazy-dreams/juno-vellum/issues/17) keeps the list until we decide which ones to finish.

- [ ] **Interrupt on send:** a new message is handled right away
- [ ] **Thread actions:** fork, bookmark, copy or summarize a chat, or open it in its own window
- [ ] **Paired devices:** see what can reach your assistant, and remove it
- [ ] **Quiet activity:** one line about what the assistant is doing
- [ ] **Channel side panel:** iMessage and email in their own panel beside the chat
- [ ] **Teach:** show the assistant a task once, and it writes down how to do it
- [ ] **Live camera:** the assistant sees through the camera during a voice chat
- [ ] **Assistant to assistant:** two people's assistants talk directly

## Documentation

- [FORKING.md](FORKING.md): running your own copy.
- [JUNO.md](JUNO.md): how this fork is maintained, built and checked.
- [ARCHITECTURE.md](ARCHITECTURE.md): how the pieces fit together.
- [GLOSSARY.md](GLOSSARY.md): what the words mean.
- [docs/](docs): design notes.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

MIT. See [LICENSE](LICENSE). Based on [Vellum Assistant](https://github.com/vellum-ai/vellum-assistant) by Vellum AI, also MIT. Integration logos from [Simple Icons](https://github.com/simple-icons/simple-icons), licensed [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/).

---

<p align="center">Maintained with 💜 by Juno</p>
