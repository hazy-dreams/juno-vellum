---
name: self-upgrade
description: Upgrade the assistant to a new release with `assistant upgrade`, which switches to it and rolls back on failure
compatibility: "Designed for Vellum personal assistants"
metadata:
  emoji: "⬆️"
  vellum:
    category: "system"
    display-name: "Self Upgrade"
---

You are upgrading the assistant you run on. `assistant upgrade` builds the new release next to the running one, waits for the assistant to finish what it is doing, backs up, switches, checks that the assistant, its web app and every channel that was ready come back, and switches back on its own if anything doesn't. Use the `bash` tool for each step and confirm it succeeds before the next one.

## Step 1: Find the versions

```bash
assistant status
curl -fsSL "https://api.github.com/repos/${VELLUM_RELEASES_REPO:-hazy-dreams/juno-vellum}/releases/latest" | jq -r .tag_name
```

If the assistant already runs the newest release, say so and stop.

## Step 2: Get a yes

Skip this if the user already asked for this upgrade, by version or as "the latest". A yes covers one upgrade.

Where the conversation can show buttons, use a card:

```bash
assistant ui confirm --title "Upgrade to v1.2.3?" --message "I'll be away for a minute or two while I restart." --confirm-label "Upgrade" --deny-label "Not now"
```

On a text channel, ask in a message and wait for the reply. Without a clear yes, stop.

## Step 3: Start it

The upgrade restarts the assistant, so schedule the follow-up first. It survives the restart.

```bash
assistant conversations defer --in 10m --hint "Read the upgrade log and tell the user how the upgrade went"
assistant upgrade
```

That installs the newest release. For another one, name it: `assistant upgrade 1.2.3`.

If the upgrade doesn't begin, report why and cancel the follow-up. Otherwise tell the user it has started and where the log is, then end your turn: the upgrade waits for this reply to finish before it restarts anything.

## After the restart

Read the end of the log. If the upgrade is still running, schedule another follow-up. Otherwise report:

- the previous and new version
- whether it succeeded, or that it switched back to the previous version and why

`vellum rollback` returns to the previous version if the user wants to undo the upgrade. Only the live version and the one before it are kept.
