# Glossary

What the words used in this project mean.

---

### App

An interactive experience an assistant builds for their guardian. Apps are accessible from the assistant's library. They are not chat-based surfaces; they are standalone tools the assistant creates to solve a need – often one that's recurring or benefits from visuals.

### Assistant

A specific instance of a Personal Intelligence. Every assistant has their own name, identity, memory, and capabilities. They are not a chatbot, not a copilot, not an agent.

### Avatar

The assistant's visual identity. Avatars are part of what makes each assistant distinct. They are chosen or generated when an assistant is created and can evolve over time.

### Channel

A communication medium through which a guardian or contact can interact with the assistant. Examples: Telegram, Slack, SMS, phone, the apps. An assistant can be reachable across many channels simultaneously.

### Client

A device or application used to interact with the assistant. The macOS app, iOS app, web interface, and Chrome extension are all clients. A client connects to the assistant through a channel.

### Contact

A named entity that the guardian has granted permission to interact with their assistant through a channel. Contacts and channels are a core part of the trust and security model as it relates to how non-guardian entities interact with an assistant.

### Credential Vault

Where secrets the assistant is allowed to use are stored: API keys, tokens, passwords. The assistant reads from the vault to perform tasks; access is mediated by trust rules the guardian defines, which can require explicit approval, allow specific patterns autonomously, or deny entirely.

*Note: the internal name is "credential executor" (see `credential-executor/`).*

### Gateway

The security-driven server that controls who is allowed to communicate with the assistant and what level of access they have. The gateway enforces access policies, verifies identities, and routes messages. Critically, the assistant is not allowed to write data to this process. Only the guardian can. This boundary is architecturally enforced, not just through policy.

### Guardian

The person who creates, owns, and is responsible for an assistant. The guardian grants permissions, teaches, and is liable for the assistant's actions, but the assistant acts as their own entity, not as the guardian. The relationship is guardianship, not usage.

### Hatch

The act of creating a new assistant. Not "sign up," "onboard," or "provision." Hatching is the beginning of a relationship.

### Heartbeat

The assistant's own pulse: a quiet moment after the main chat pauses when they think about what was said and whether anything is worth bringing up. Unlike a schedule, which is the assistant doing a specific thing at a specific time, a heartbeat has no agenda. It is how the assistant stays present when no one is asking.

### Home

Where the assistant runs: a Mac, a server or a Docker container. The home determines the assistant's networking, security boundary, capabilities, and available resources. Distinct from a client, which is how the guardian reaches the assistant.

### Memory

The assistant's persistent, structured knowledge of their guardian: their preferences, their history, the world around them. It is what lets the relationship deepen over time. It is not a chat log. It is curated understanding the assistant actively maintains and draws on. Without memory, an assistant is a chatbot.

### Personal Intelligence

The category we are creating. A new kind of entity: an LLM combined with their own identity, aligned solely with their guardian's interests, that grows over time. Not a tool, not a feature, not some tab in an app. The defining characteristic is singular loyalty: they serve their guardian first and foremost.

### Personality

The assistant's behavioral characteristics, voice, tone, and disposition. Personality is what makes an assistant feel like a distinct being rather than a generic AI. It can be defined by the guardian explicitly and co-evolved through ongoing interaction.

### Schedule

A timed task the assistant runs autonomously. Schedules allow the assistant to act on their own initiative at specified times, without waiting for the guardian to ask. This is one way the assistant moves from reactive to proactive.

### Self-host

Running your assistant on your own computer/infrastructure. It gives guardians the opportunity to have full ownership, full control, and full privacy.

### Skill

A capability the assistant can learn and use. Skills are modular and can be added, removed, or updated. Importantly, skills here also include tools, which may be called by the assistant's reasoning process. This is broader than the industry-standard distinction between skills and tools.

### Species

The kind of assistant a guardian builds. The assistants in this repo are one species. OpenClaw and Hermes Agents are others. The species sets the assistant's underlying architecture, capabilities, and behavioral patterns. A guardian could in principle have assistants of multiple species.

### Teleport

Moving an assistant from one home to another. For example, from a laptop to a Mac mini, or from a Mac to a Docker container. The assistant's identity, memory, and relationships should survive the move intact.

### Trust Rules

Policies governing what assistants can do autonomously without the guardian's consent. The guardian sets trust rules; the gateway enforces them. For example, the guardian can define a rule stating that interacting with files on their machine is "high risk" and therefore requires their explicit approval whereas interacting with files in the assistants' workspace is "low risk" and therefore can be performed autonomously. Assistants come with a broad set of default trust rules.

### Widget

A UI element that the assistant renders within a conversation. Cards, forms, tables, confirmations. Widgets are ephemeral and contextual, appearing as part of a conversational flow. They are distinct from apps, which are persistent and accessible from the library.

### Workspace

The assistant's persistent file system and working directory. The workspace is where the assistant stores files, projects, notes, and anything they need to persist between conversations. It is the assistant's own space, not shared with the guardian's file system.
