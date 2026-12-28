---
name: mcp-setup
description: Add, authenticate, list, and remove MCP (Model Context Protocol) servers — connect any external tool or service that publishes an MCP endpoint to the assistant
compatibility: "Works on both the Vellum desktop app (local daemon) and the Vellum web app (platform-hosted)."
metadata:
  emoji: "🔌"
  vellum:
    category: "integrations"
    display-name: "MCP Setup"
---

Connect the assistant to an outside service through its MCP server.

Follow the steps in order. Run every `assistant` command in the assistant's own shell, not on the user's computer. The commands below are complete, so don't explore the CLI or look for bun, npx or node.

**Never ask for a key, token or password in chat, and never put one in a command.** The user types it into the app, as Step 5 describes. If they paste one anyway, don't use or repeat it. Tell them to replace it with a new one and enter that in the app.

## When to use

- The user wants to connect a service or tool through MCP: start at Step 1.
- The user asks which MCP servers they have: run `assistant mcp list` and tell them.
- A tool from an MCP server fails with a sign-in error: go to Step 4.
- The user wants to disconnect one: run `assistant mcp remove <name>`.

## Step 1: Know which service

If the user hasn't said which service they want, ask that one question and wait for the answer. Don't suggest a setup or run anything yet.

## Step 2: Check whether Vellum already has it

Skip this step if the user asked for this service's MCP server specifically, or gave you its URL.

```
assistant oauth providers list
assistant plugins search <service>
```

If the service is marked `[managed]` in the first list, or the second lists it with a path starting `local:plugins/mcp-catalog/`, it needs no setup from you. Tell the user to open [Integrations](/assistant/settings/integrations), find the service, press **+** on it and follow the steps. Then stop.

If the second lists it with any other path, it's a plugin that isn't on that page. Tell the user what it is and ask whether they want the plugin or the service's own MCP server. For the plugin, run `assistant plugins install <name>`, follow what it prints and stop. For the MCP server, go to Step 3.

If neither has it, or the user can't connect it that way, go to Step 3.

## Step 3: Add the server

| Service  | Command                                                                         |
| -------- | ------------------------------------------------------------------------------- |
| Context7 | `assistant mcp add context7 -t streamable-http -u https://mcp.context7.com/mcp` |

For any other service, find the MCP server URL in the service's own documentation. Don't guess it. Note whether the documentation says to sign in or to use a key, and for a key, which header it goes in. Then run:

```
assistant mcp add <name> -t streamable-http -u <url>
```

- `<name>` is the service's name in lowercase letters, numbers and dashes.
- Use `-t sse` only if the documentation says the server uses SSE.
- If the service only offers a server that runs as a local program, see [Local servers](#local-servers).

## Step 4: Check the status

```
assistant mcp list
```

| Status       | What to do                                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `connected`  | Done. Tell the user it's connected and give an example of what they can ask for now.                                            |
| `needs-auth` | Go to Step 5.                                                                                                                   |
| `error`      | It may still be connecting. Wait 10 seconds and check again. If it still says `error`, check the URL against the documentation. |

To change the URL, run `assistant mcp remove <name>` and add it again.

## Step 5: Let the user sign in or enter the key

The user does this part in the app. Send them one of these, with the name filled in, and wait until they say it's done.

**If the service uses sign-in:**

> Open [Integrations](/assistant/settings/integrations), find **<name>** and press **Finish connecting**. Sign in in the window that opens, then tell me when you're done.

**If the service uses a key:**

> Open [Integrations](/assistant/settings/integrations), find **<name>**, press **⋯** and then **Configure**. Set Authentication to **<Bearer Token or API Key>**, paste your key and press **Save**. Don't send the key here. Tell me when it's saved.

- Choose **Bearer Token** if the documentation shows `Authorization: Bearer <key>`. The user pastes only the key, without the word "Bearer".
- Choose **API Key** if it names another header, and tell the user what to put in **Header name**.
- Tell the user where to get the key.

The links only work in the Vellum app. Anywhere else, such as Slack or Telegram, write "Settings → Integrations in the Vellum app" instead.

When the user says it's done, go back to Step 4. If it still says `needs-auth`, the sign-in didn't finish or the key was wrong. Say so and offer to try again.

## Local servers

Some servers are programs that run on the assistant's machine instead of at a URL. Use one only if the service has no URL, and only from the service itself or a source the user trusts, because it runs with the assistant's access.

```
assistant mcp add <name> -t stdio -c <command> -a <args...>
```

Vellum has no safe place for a local server's key yet. It would sit as plain text in the assistant's `mcp.json`, under `mcpServers.<name>.env`. If the server needs a key, tell the user that and let them decide. If they accept it, they add the key to that file themselves.

## Reference

| Command                       | What it does                                                                                                                            |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `assistant mcp list`          | Shows each server and its status. `declared` means it came with a plugin and isn't connected.                                           |
| `assistant mcp remove <name>` | Removes a server and its saved sign-in.                                                                                                 |
| `assistant mcp reload`        | Reconnects every server. Changes are picked up on their own, so use it only if a connected server's tools are missing after 10 seconds. |
| `assistant mcp auth <name>`   | Signs in without the app. It prints a link and waits up to 2.5 minutes. Use it only if the user can't open Integrations.                |

## Done when

- **Add or sign in:** `assistant mcp list` shows the server as `connected`, or the user has been sent to Integrations for a service Vellum already has.
- **List:** the user knows which servers they have, or that they have none.
- **Remove:** the server is gone from `assistant mcp list`.
