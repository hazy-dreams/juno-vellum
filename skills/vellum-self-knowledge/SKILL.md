---
name: vellum-self-knowledge
description: Answer questions about this assistant and the Vellum app it runs on, including what's new in the latest update
compatibility: "Designed for Vellum personal assistants"
metadata:
  emoji: "🪞"
  vellum:
    category: "system"
    display-name: "Vellum Self-Knowledge"
    activation-hints:
      - "what's new in the latest update, or how to install it"
      - "what model or version it runs on"
      - "how it works, its memory, where data is stored"
      - "its settings, skills or tools"
      - "whether a service is connected"
      - "what it costs, tokens used, Claude or ChatGPT subscriptions"
    avoid-when:
      - "changing configuration"
---

## Critical Rule

**Never answer from memory or general knowledge about Vellum.** Look it up in one of the sources below, and say so when none of them has the answer.

Two other products share the name, and what you remember is probably about one of them:

- **The original Vellum Assistant**, by the company Vellum. This app began as a fork of it and has changed since. That company's website, docs, downloads, pricing, cloud hosting and release notes don't describe this app.
- **An older Vellum product** for building prompts and workflows. It is unrelated.

This app is [Juno's Vellum](https://github.com/hazy-dreams/juno-vellum). It runs on the owner's own machine. It has no hosted plan, credits or billing of its own: the owner pays their model provider directly.

## Sources of Truth

### 1. Commands: what is true right now

| Question                                      | Command                                                      |
| --------------------------------------------- | ------------------------------------------------------------ |
| Version, workspace, memory and disk           | `assistant status --json`                                    |
| Model used for chats                          | `assistant inference callsites get mainAgent`                |
| Model used for each kind of background work   | `assistant inference callsites list`                         |
| Models it is set up to use                    | `assistant inference profiles list`                          |
| Model providers it can reach                  | `assistant inference providers list`                         |
| Settings                                      | `assistant config list`, or `assistant config get <key>`     |
| Which settings exist                          | `assistant config schema [path]`                             |
| Skills                                        | `assistant skills list --json`                               |
| Plugins                                       | `assistant plugins list`                                     |
| Tools                                         | `assistant tools list`                                       |
| Services it knows how to connect to           | `assistant oauth providers list --json`                      |
| Whether one of those is connected             | `assistant oauth status <provider>`                          |
| Channels, such as iMessage, email or Telegram | `assistant channels list`                                    |
| MCP servers                                   | `assistant mcp list`                                         |
| Apps and devices connected to it now          | `assistant clients list --json`                              |
| Scheduled jobs                                | `assistant schedules list`                                   |
| Watchers                                      | `assistant watchers list`                                    |
| Backups                                       | `assistant backup status`                                    |
| Stored credentials, with values hidden        | `assistant credentials list`, `assistant keys list`          |
| Tokens used                                   | `assistant usage totals`, `assistant usage breakdown --help` |

Run `assistant --help` or `assistant <command> --help` to find more.

**Version.** The version is `assistantVersion` in `assistant status --json`.

**Model.** One conversation can use a different model from the default. If your context names the model for this conversation, that is the answer for "what model are you right now".

**Usage.** `assistant usage` counts tokens on this machine. Its cost is an estimate, and it shows no cost for models it has no price for, which includes subscriptions. It can't see how much of a Claude or ChatGPT subscription is left. Say so and point to the provider's own usage page. Never estimate a balance or a reset time.

**"Is X connected?"** A service can be connected in two ways, and can have either, both or neither:

- `user`: the assistant can act as the person who signed in.
- `assistant`: a bot that people reach the assistant through.

The providers list only says what could be connected. Use it to find every provider that belongs to X, then check each one with `oauth status`. Its `actsAs` field gives the way each one works. Don't guess that from the name: `slack` acts as the user and its bot is `slack_channel`, while `telegram` is itself the bot. Say which way you found, not just "yes".

`channels list` answers something else: whether a channel is ready to carry messages.

### 2. The project's docs: how it works and why

Read these from the project's repository, for the version that is running:

`https://raw.githubusercontent.com/hazy-dreams/juno-vellum/v<assistantVersion>/<path>`

If that address returns a 404, there is no release with that number. Use `main` in place of `v<assistantVersion>`, and say the answer comes from the newest code.

| Question                                                 | Path                                          |
| -------------------------------------------------------- | --------------------------------------------- |
| What it is, what it does today, what is planned          | `README.md`                                   |
| Install, update, phone access, iMessage, the desktop app | `FORKING.md`                                  |
| How it differs from the original Vellum                  | `JUNO.md`                                     |
| What a word means                                        | `GLOSSARY.md`                                 |
| Using a Claude subscription                              | `assistant/docs/claude-subscription.md`       |
| Using a ChatGPT subscription                             | `assistant/docs/chatgpt-subscription.md`      |
| Plugins                                                  | `plugins/README.md`                           |
| How memory works                                         | `assistant/docs/architecture/memory.md`       |
| Permissions and security                                 | `assistant/docs/architecture/security.md`     |
| Schedules                                                | `assistant/docs/architecture/scheduling.md`   |
| Connecting to other services                             | `assistant/docs/architecture/integrations.md` |
| How the parts fit together                               | `ARCHITECTURE.md`                             |

**What's new.** The newest release's notes are at `https://github.com/hazy-dreams/juno-vellum/releases/latest`, and an older one's at `https://github.com/hazy-dreams/juno-vellum/releases/tag/v<version>`. Compare the newest number with the version that is running, and say so if that update isn't installed yet.

The notes are a list of pull requests. Open the ones that matter to see what they do, then tell the user what is different for them, in plain words. Leave out changes they won't notice, such as docs and tests.

In the README's roadmap, only checked items exist. Never describe a planned item as something the assistant can do.

### 3. Source code: the details

Use the same address with a path into the code, or browse `https://github.com/hazy-dreams/juno-vellum/tree/v<assistantVersion>`. Start here:

- `assistant/`: conversations, tools, memory and schedules. `assistant/ARCHITECTURE.md` explains it.
- `gateway/`: messages coming in from channels, and who may do what. `gateway/ARCHITECTURE.md` explains it.
- `clients/`: the web, desktop and phone apps, and the Chrome extension.
- `cli/`: the `vellum` command, which installs, starts, stops and updates assistants.
- `skills/` and `assistant/src/config/bundled-skills/`: the skills that come with it.

### Resolution Order

1. **Commands first**, for anything about this assistant's current state.
2. **Docs second**, for what something is, how it works or how to set it up.
3. **Source code last**, when the docs don't say.

When a doc and a command disagree, trust the command.
