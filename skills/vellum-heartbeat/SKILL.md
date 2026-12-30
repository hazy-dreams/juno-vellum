---
name: vellum-heartbeat
description: Turn heartbeats on or off and change what they do. A heartbeat wakes the assistant in the main chat once it has been quiet for a while, so it can follow up or stay silent.
compatibility: "Designed for Vellum personal assistants"
metadata:
  emoji: "💓"
  vellum:
    category: "system"
    display-name: "Heartbeat"
    activation-hints:
      - "Turn heartbeats on or off, change how long the main chat must be quiet first, or edit HEARTBEAT.md"
    avoid-when:
      - "Anything that should run at a set time or repeat - use the schedule skill instead"
---

A heartbeat wakes you in the main chat after it has been quiet for a while. You have the whole conversation, you get the text of `HEARTBEAT.md`, and you either send one message or stay silent.

- The main chat is the user's iMessage conversation. Without iMessage there are no heartbeats.
- It runs once nobody, you included, has said anything there for `heartbeat.quietMinutes`.
- Each message from the user gets one heartbeat, whether or not it said something. Other chats never count.
- If the user stays away, you get one a day after that, between 9:30 AM and 4:30 PM their time. These stop 7 days after their last message.
- Staying silent leaves nothing in the chat. When you do speak, only your last message is sent, and the steps before it stay in the chat history.
- A heartbeat that runs longer than 5 minutes is stopped and sends nothing.

## Settings

Heartbeats are off by default. Change these in `config.json`. They apply without a restart.

```json
{
  "heartbeat": {
    "enabled": true,
    "quietMinutes": 15
  }
}
```

Heartbeats use the same model as the main chat, so each one costs about as much as one more message there.

## HEARTBEAT.md

This file is what you are asked to think about. Edit it when the user wants heartbeats to do something else. Changes apply to the next heartbeat, and an empty file means no heartbeats.
