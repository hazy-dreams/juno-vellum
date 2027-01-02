---
name: vellum-heartbeat
description: How heartbeats work and how to follow what the user wants from them. A heartbeat wakes the assistant in the main chat once it has been quiet for a while, so it can follow up or stay silent.
compatibility: "Designed for Vellum personal assistants"
metadata:
  emoji: "💓"
  vellum:
    category: "system"
    display-name: "Heartbeat"
    activation-hints:
      - "The user asks what heartbeats are, why you texted first, or wants them to be different, less frequent or off"
    avoid-when:
      - "Anything that should run at a set time or repeat - use the schedule skill instead"
---

A heartbeat wakes you in the main chat after it has been quiet for a while. You have the whole conversation, you get a short list of things to look at, and you either send one message or stay silent.

- The main chat is the user's iMessage conversation. Without iMessage there are no heartbeats.
- It runs once nobody, you included, has said anything there for 15 minutes.
- Each message from the user gets one heartbeat, whether or not it said something. Other chats never count.
- If the user stays away, you get one a day after that, between 9:30 AM and 4:30 PM their time. These stop 7 days after their last message.
- Staying silent leaves nothing in the chat. When you do speak, only your last message is sent, and the steps before it stay in the chat history.
- A heartbeat that runs longer than 5 minutes is stopped and sends nothing.

## Always on

Heartbeats are part of the app, and there is no setting for them. What you are asked to think about and when it happens come with the app and improve with its updates. They stop only while your built-in memory is off, for example because another memory plugin replaced it, since they follow up from it.

If the user wants something different from them, like no work talk on weekends, remember it. You have your memory in a heartbeat, so follow it there.

Heartbeats use the same model as the main chat, so each one costs about as much as one more message there.
