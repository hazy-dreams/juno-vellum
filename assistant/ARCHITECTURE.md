# Assistant Architecture

This document owns assistant-runtime architecture details. The repo-level architecture index lives in [`/ARCHITECTURE.md`](../ARCHITECTURE.md).

### Claude subscription profiles

The `claude-agent-sdk` provider selects an SDK-owned agent loop through the
ordinary model/profile resolver. Vellum retains its canonical conversation,
executor, permissions and client-event boundaries; tool-free auxiliary jobs use
the same SDK provider through existing routing and retry conventions. The profile
picker uses explicit no-prompt SDK model discovery; saved SDK-owned model IDs
remain valid independently of the offline catalog. See
[Claude subscription runtime](docs/claude-subscription.md) for authentication,
resume, hook boundaries, testing and third-party licensing.

### ChatGPT subscription profiles

ChatGPT subscription conversations run in OpenAI's Codex, whose session holds
what the model sees. Codex plugs in as a `Provider`, so Vellum's agent loop still
runs every turn, tool and approval. Vellum sends only new messages and keeps its
own full transcript. See
[ChatGPT subscription runtime](docs/chatgpt-subscription.md) for the session,
compaction and model switching.

### Channel Transport Hints

- Inbound payloads carry optional transport `hints` and a `uxBrief` in `sourceMetadata`. The gateway builds them per channel in `gateway/src/channels/transport-hints.ts`, for example to keep dashboard-only steps out of a chat-only channel. App clients can send `hints` with their transport metadata.
- Runtime assembly injects the hints as a `<transport_hints>` block (`src/daemon/conversation-runtime-assembly.ts`) and strips the block from history (`src/context/strip-injections.ts`). Slack conversations skip it because they render their own transcript.
- `uxBrief` is used only when a conversation title is generated (`src/persistence/conversation-title-service.ts`).

### Guardian Actor Context (Unified Across Channels)

- The gateway classifies every inbound sender (`gateway/src/risk/trust-verdict-resolver.ts`) and stamps the verdict on the payload. The runtime turns that verdict into a `TrustContext` through `src/runtime/trust-verdict-consumer.ts`, for channel messages and for inbound call setup alike.
- `src/runtime/trust-context-resolver.ts` holds the routing-state helpers, plus one local guardian-or-unknown lookup for app turns whose gateway verdict came back `unknown`.
- For non-guardian turns, runtime assembly adds the sender's identity and trust fields to the `<turn_context>` block (`buildUnifiedTurnContextBlock()` in `src/plugins/defaults/turn-context/unified-turn-context.ts`).
- Voice calls follow the same contract: the call setup flow (`src/calls/call-setup-flow.ts`) hands the caller's trust context to `CallController`, and rebuilds it as soon as verification succeeds, so the first turn after verification already has the right trust.
- The verification steps themselves (DTMF or spoken code, the call setup state machine) are voice-only. Only classification is shared.

### Safe Storage Limits

Safe storage limits protect the workspace volume from running out of disk. The disk pressure guard samples storage continuously and blocks work, injects cleanup guidance, and narrows tool access while the workspace is critically full.

**Disk pressure state:** `src/daemon/disk-pressure-guard.ts` samples the filesystem containing the workspace on a timer (`DISK_PRESSURE_CHECK_INTERVAL_MS`) through `src/util/disk-usage.ts`. The shared sampler uses `statfsSync` filesystem counters for the guard, detailed health, and resource monitor. Docker named volumes and minikube hostPath volumes report the backing filesystem, including usage outside the workspace; directory sizes and provisioned quotas are not measured. At or above `DISK_PRESSURE_THRESHOLD_PERCENT`, unless at least `DISK_PRESSURE_MIN_FREE_FLOOR_MB` is still free, it creates an in-memory lock with `lockId`, usage snapshot, `acknowledged`, `overrideActive`, `effectivelyLocked`, and the blocked capabilities `agent-turns`, `background-work`, and `remote-ingress`. The lock clears when usage drops below the lower `DISK_PRESSURE_CLEAR_THRESHOLD_PERCENT`, when enough space is free, when a disk reading fails, or when the process restarts; the gap between the two thresholds keeps it from flapping. `acknowledgeDiskPressureLock()` only lets the guardian enter cleanup mode; `overrideDiskPressureLock()` requires the exact confirmation phrase (`DISK_PRESSURE_OVERRIDE_CONFIRMATION`) and disables the effective lock while usage remains critical.

**Runtime API and events:** `src/runtime/routes/disk-pressure-routes.ts` exposes `GET /v1/disk-pressure/status`, `POST /v1/disk-pressure/acknowledge`, and `POST /v1/disk-pressure/override`. Route auth policies require normal runtime protection, and `disk_pressure_status_changed` events are emitted when the status changes so clients can update live.

**Turn policy:** `src/daemon/disk-pressure-policy.ts` classifies turns before the main agent loop. Local guardian/owner turns are allowed in cleanup mode; trusted contacts, non-guardian actors, unknown remote senders, background conversations, direct wakes, and non-main LLM call sites are blocked while `effectivelyLocked` is true. Blocked turns emit terminal conversation errors rather than reaching the provider.

**Background work:** Heartbeats, scheduled tasks, filing work, retry sweeps, and background tool completions call `src/daemon/disk-pressure-background-gate.ts` before starting work. While effectively locked they skip the wake or job and log throttled disk-pressure fields.

**Prompt and tools:** The agent loop marks a cleanup-mode turn on the conversation (`diskPressureCleanupModeActive`), and the injector in `src/plugins/defaults/workspace/injectors.ts` then adds the concise `<disk_pressure_warning>` block. The instruction tells the assistant to warn first, call `skill_load` for `system-storage-cleanup`, and explain that background processes and trusted-contact messages are blocked. Tool setup marks the turn as cleanup mode; `skill_load` remains available so the assistant can load the cleanup skill (or another already-installed skill) for its instructions, but under the lock it performs **no side effects**: it skips catalog auto-install (workspace writes / `bun install`) and strips inline command tokens instead of executing them, so loading a skill cannot write to the workspace or run shell. `skill_execute` and skill-origin tools remain unavailable, and a loaded skill's own tools stay filtered by the cleanup allowlist. The bundled `system-storage-cleanup` skill (`src/config/bundled-skills/system-storage-cleanup/SKILL.md`) carries the detailed cleanup procedure and deletion safety rules, including read-only SQLite diagnosis only. `src/tools/tool-approval-handler.ts` rejects non-cleanup-safe tools, and foreground shell inspection remains available while background `bash` and `host_bash` modes are rejected. When a new lock is created, active background terminal tools are cancelled with reason `disk_pressure`.

### Resource Pressure Monitoring

Resource pressure monitoring reports sustained CPU/memory pressure on platform-hosted assistants so clients can suggest a plan upgrade. Unlike disk pressure it never locks or blocks work; it is observe-and-report only.

**Guard state:** `src/daemon/resource-pressure-guard.ts` is gated on `getIsPlatform()`: off-platform there is no plan allocation to measure against, so the guard stays disabled and samples nothing. On platform it samples every 30 seconds. CPU percent comes from the shared rolling container CPU sampler (`src/util/container-cpu-sampler.ts`) measured against the cgroup CPU allocation (null when no CPU cores are reported); memory percent is the working set (cgroup usage minus reclaimable file cache) measured against the container memory limit. Each signal keeps a 20-sample window (10 minutes) with hysteresis: it enters `elevated` only when the window is full and at least 18 samples exceeded the enter threshold (CPU 85%, memory 90%), and clears only after 10 consecutive samples below the clear threshold (CPU 70%, memory 80%). An unavailable sample resets that signal's window; when both samples fail the status becomes `unknown` with the sample error. The overall state is `elevated` while either signal holds.

**Runtime API and events:** `src/runtime/routes/resource-pressure-routes.ts` exposes the read-only `GET /v1/resource-pressure/status` (scope `settings.read`, actor principals); there are no acknowledge or override transitions. `resource_pressure_status_changed` events broadcast the same status shape, but only on substantive transitions: the raw percents and `lastCheckedAt` are excluded from the change fingerprint so the 30-second cadence does not spam the SSE hub. The canonical wire contract lives in `src/api/events/resource-pressure-status-changed.ts`.

**Lifecycle:** `src/daemon/resource-pressure-guard-lifecycle.ts` starts the guard at daemon boot with the first sample deferred onto a macrotask so it never blocks startup, and stops the guard (cancelling any pending deferred sample) on shutdown. The web chat banner built on this status is documented in the repo-level [`/ARCHITECTURE.md`](../ARCHITECTURE.md) "Resource Pressure Monitoring" section.

### OOM Priority

When the container hits its memory limit, the kernel kills the process with the highest `oom_score` (memory share plus `oom_score_adj`). `src/util/oom-priority.ts` steers that choice so the assistant is never the victim of a runaway tool: the daemon sets itself to -700 as the first thing in `runDaemon`, before any spawn. Children inherit the parent's value at fork, so every spawn path resets its child: shell children get +1000 from the Linux prefix in `buildShellInvocation` (`packages/environments`), desktop children and ACP agents and terminals get +1000 from `withOomScoreAdj`, an `sh -c ... exec` wrapper that keeps pid and process group, and workers, the embedding worker, and Qdrant get 0 from a parent-side write right after spawn (the resource monitor gets -500 so it outlives everything but the daemon and records the kill). The monitor also sweeps the daemon's descendants every few seconds (`src/monitoring/oom-inheritance-sweep.ts`) and writes 0 over any negative value it finds, logging the comm, so a spawn path that forgets the reset degrades to a few seconds of inherited protection instead of a protected runaway. Bundled plugins (the memory plugin's rerank worker, for one) rely on the sweep rather than importing the helper, since the plugin import boundary forbids reaching outside the plugin. Raising never needs a capability; lowering needs `CAP_SYS_RESOURCE`, which the platform grants and self-hosted Docker does not, where the daemon simply stays at 0. Nothing here caps a single process or acts early: it only decides who dies once the kernel has to kill.

**Verification telemetry:** the resource monitor reports kernel OOM kills in the container as a `watchdog` event with `check_name` `oom_kill` (`src/monitoring/oom-kill-reporter.ts`). It reads the kernel log through `dmesg` (the `/dev/kmsg` device is not mounted in the container; `dmesg` uses the syslog syscall, which the Kata profile permits) when the cgroup `memory.events` kill counter moves, on its first scan after start (the kill that took the daemon down restarts the monitor with it), and once a minute as a fallback. The log is shared by every container on that kernel, so a kill is attributed by the cgroup path in the kernel's `oom-kill:` header, matched against the container's own id, which it reads from the runtime-named mounts in `/proc/self/mountinfo` because `/proc/self/cgroup` reads `/` inside a cgroup namespace (`attribution: "cgroup"`). The kernel rate-limits that header in a burst, so header-less kills are attributed by the counter, re-read after the log: credit left after the header-attributed kills names header-less kills oldest first, header-less kills beyond the credit are another container's, and credit for a kill counted but not yet logged is spent on the next scan or reported unnamed (`attribution: "cgroup_counter"`). The first scan and hosts without the counter claim every new kill not assigned elsewhere by a header (`attribution: "kernel_log"`). The `detail` bag lists each victim's comm, `oom_score_adj` and resident size, the cgroup memory figures at the time, and `killed_daemon`, detected by the daemon's -700 score rather than a pid the restart has since replaced; where the log is unreadable a counter move still yields a victimless event. A cursor (kernel boot id plus last log timestamp) on the monitor data dir advances only after the event is queued, so a telemetry store outage delays a report rather than losing one, and resets when the kernel reboots.

### Single-Header JWT Auth Model

All HTTP API requests use a single `Authorization: Bearer <jwt>` header for authentication. The JWT carries identity, permissions, and policy versioning in a unified token.

**Token schema (JWT claims):**

| Claim           | Type                                    | Description                                                        |
| --------------- | --------------------------------------- | ------------------------------------------------------------------ |
| `iss`           | `'vellum-auth'`                         | Issuer — always `vellum-auth`                                      |
| `aud`           | `'vellum-daemon'` or `'vellum-gateway'` | Audience — which service the token targets                         |
| `sub`           | string                                  | Subject — encodes principal type and identity (see patterns below) |
| `scope_profile` | string                                  | Named permission bundle (see profiles below)                       |
| `exp`           | number                                  | Expiry timestamp (seconds since epoch)                             |
| `policy_epoch`  | number                                  | Policy version — stale tokens are rejected with `refresh_required` |
| `iat`           | number                                  | Issued-at timestamp                                                |
| `jti`           | string                                  | Unique token ID                                                    |

**Subject patterns:**

| Pattern                                  | Principal Type | Description                         |
| ---------------------------------------- | -------------- | ----------------------------------- |
| `actor:<assistantId>:<actorPrincipalId>` | `actor`        | Desktop or CLI client               |
| `svc:gateway:<assistantId>`              | `svc_gateway`  | Gateway service (ingress, webhooks) |
| `svc:daemon:<identifier>`                | `svc_daemon`   | Daemon service token (local)        |
| `local:<assistantId>:<conversationId>`   | `local`        | Local session or single-route grant |

**Scope profiles:**

| Profile              | Scopes                                                                                                                                                | Used by                                      |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `actor_client_v1`    | `chat.{read,write}`, `approval.{read,write}`, `settings.{read,write}`, `attachments.{read,write}`, `calls.{read,write}`, `feature_flags.{read,write}` | Desktop, CLI clients                         |
| `contact_client_v1`  | `chat.write`, `approval.write`, `attachments.write`                                                                                                   | Non-guardian contact clients                 |
| `gateway_ingress_v1` | `ingress.write`, `internal.write`                                                                                                                     | Gateway channel inbound + webhook forwarding |
| `gateway_service_v1` | `chat.{read,write}`, `settings.{read,write}`, `attachments.{read,write}`, `internal.write`                                                            | Gateway service-to-daemon calls              |
| `local_v1`           | `local.all`                                                                                                                                           | Local (loopback) conversation sessions       |
| `oauth_proxy_v1`     | `oauth.proxy`                                                                                                                                         | OAuth passthrough proxy route only           |
| `speech_relay_v1`    | `speech.relay`                                                                                                                                        | Daemon dial of the gateway speech relay only |
| `ui_page_v1`         | `settings.read`                                                                                                                                       | Served UI pages                              |

**Identity lifecycle:**

The gateway mints, stores and rotates every client token.

1. **Bootstrap**: `POST /v1/guardian/init` with `{ platform, deviceId }` mints an access and refresh token pair for the guardian. How the endpoint is protected depends on the deployment: the platform authenticates callers before they reach a managed gateway, a Docker install requires a single-use bootstrap secret, and a bare local install accepts loopback callers only. The public ingress blocks the path. The CLI calls it while hatching and stores the result.

2. **Refresh**: `POST /v1/guardian/refresh` exchanges a refresh token for a new pair. Each refresh token works once; presenting a used one is detected and revokes its whole family.

3. **Local identity**: the daemon's own in-process sessions carry a synthetic `local_v1` context (`src/runtime/local-actor-identity.ts`) tied to the gateway's guardian binding. HTTP callers need a token, loopback included, apart from the few public endpoints `src/runtime/http-server.ts` answers before the check, such as health probes.

**Audience:** The daemon accepts `vellum-daemon` tokens, which the gateway mints when it forwards a request, and falls back to `vellum-gateway` tokens for local clients that call it directly. Both services share one signing key.

**Token role:** Each access and refresh token records the principal it belongs to, `guardian` or `contact`. The role picks the scope profile at mint time, and rotation carries it forward.

**Route policy enforcement:** Every `RouteDefinition` carries its own `policy`: required scopes, allowed principal types and trust classes. `enforcePolicy()` in `src/runtime/auth/route-policy.ts` checks the AuthContext against it and returns 403 when access is denied. A guard test fails any route with a `null` policy that is not on its allowlist.

**Trust class enforcement:** A policy's `allowedTrustClasses` names whose turn may call a route, and an absent list means guardian only. A token whose scope profile is trust-checked (`isTrustCheckedScopeProfile` in `@vellumai/gateway-client`: every profile not on its exempt list, so `contact_client_v1` and any unknown profile) reaches only a route whose list admits the trust class its principal resolves to on the `vellum-shared` channel. That class is read per request, so a revoked contact is refused on its next request. A trust-exempt token counts as the guardian with no lookup, so it reaches only a route whose list admits `guardian`, which every route naming no classes does. A refused caller gets 404, as an unmatched path does. The daemon's HTTP router and the gateway's IPC proxy both apply this rule (`tokenMayReachRoute` in `@vellumai/gateway-client`), since the daemon's IPC server runs no policy check of its own.

**Credential storage:** Only hashed tokens are persisted, in the gateway database: access token hashes in `actor_token_records`, refresh token hashes in `actor_refresh_token_records`. Raw tokens are returned once and never stored server-side.

**Notification scoping:** Guardian-sensitive notifications (`notification_intent`, `notification_conversation_created`) are published with `targetActorPrincipalId`, so the event hub delivers them, live, on reconnect replay, and from the `events/tail` recovery route, only to SSE connections whose verified `actorPrincipalId` is the guardian's. Connections without a principal never receive them. The payload's `targetGuardianPrincipalId` records the scoping.

**Key source files:**

| File                                          | Purpose                                                                                       |
| --------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `src/runtime/auth/types.ts`                   | Core type definitions: `TokenClaims`, `AuthContext`, `ScopeProfile`, `Scope`, `PrincipalType` |
| `src/runtime/auth/token-service.ts`           | JWT signing, verification, and policy epoch management                                        |
| `gateway/src/auth/guardian-bootstrap.ts`      | Guardian binding and token pair minting, behind `POST /v1/guardian/init`                      |
| `src/runtime/auth/scopes.ts`                  | Scope profile resolver (`resolveScopeProfile`)                                                |
| `src/runtime/auth/context.ts`                 | AuthContext builder from JWT claims                                                           |
| `src/runtime/auth/subject.ts`                 | Subject string parser (`parseSub`)                                                            |
| `src/runtime/auth/middleware.ts`              | JWT bearer auth middleware (`authenticateRequest`)                                            |
| `src/runtime/auth/route-policy.ts`            | `RoutePolicy` type and `enforcePolicy()`                                                      |
| `gateway/src/auth/guardian-refresh.ts`        | Token rotation and replay detection, behind `POST /v1/guardian/refresh`                       |
| `src/runtime/local-actor-identity.ts`         | `buildLocalAuthContext`: synthetic local AuthContext, plus guardian principal lookup          |
| `src/runtime/local-principal-trust.ts`        | `resolveLocalPrincipalTrustContext` — local-principal trust from the gateway guardian binding |
| `src/runtime/channel-verification-service.ts` | `GuardianBinding` reads and the verification session service                                  |

### Channel-Agnostic Scoped Approval Grants

Scoped approval grants allow a guardian's approval decision on one channel (e.g., Telegram) to authorize a tool execution on a different channel (e.g., voice). Two scope modes exist: `request_id` (bound to a specific pending request) and `tool_signature` (bound to `toolName` + canonical `inputDigest`). Grants are one-time-use, exact-match, fail-closed, and TTL-bound. Full architecture details (lifecycle flow, security invariants, key files) live in [`docs/architecture/security.md`](docs/architecture/security.md#channel-agnostic-scoped-approval-grants).

### Guardian Decision Primitive

All guardian approval decisions, regardless of how they arrive, route through a single primitive in `src/approvals/guardian-decision-primitive.ts`, which centralizes decision logic for callback button handlers, the conversational approval engine, and channel text replies.

**Core API:**

| Function                        | Purpose                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `applyGuardianDecision(params)` | Apply a guardian decision against the gateway-owned request store: validate status/identity/expiry, commit via `guardian_requests_decide` (status CAS + ACL outcome, first-writer-wins, one gateway transaction), dispatch daemon side effects to the kind-specific resolver, mint a scoped grant on approve, and withdraw the request's approval cards. Returns a structured applied/failed result. |

**Security invariants enforced by the primitive:**

- Decision application is identity-bound to the expected guardian identity.
- Decisions are first-response-wins (CAS stale protection via the gateway's `guardian_requests_decide`).
- Every approval covers one call. No decision allowlists a tool for the requester.
- Scoped grant minting only fires on explicit approve for requests with tool metadata.

**Unified interaction model (buttons first, text fallback):** All guardian approval prompts follow a canonical "buttons first, text fallback" pattern. Structured button UIs are the primary interaction surface, but every prompt also carries deterministic text fallback instructions so guardians can always act even when buttons are unavailable or not used. This applies uniformly across all request kinds (`tool_approval`, `pending_question`, `access_request`) and all channels.

**Button-first path (deterministic):**

- The app shows an approval card in the guardian's conversation (`src/notifications/approval-card-builder.ts`). Its buttons go through the surface-action route to `processGuardianDecision()` (`src/runtime/guardian-action-service.ts`), which applies them through `applyGuardianDecision`.
- API clients can list prompts and decide through `GET /v1/guardian-actions/pending` and `POST /v1/guardian-actions/decision`.
- Channel transports with buttons (Telegram inline keyboards, WhatsApp reply buttons, Slack blocks) encode actions as callback data (`apr:<requestId>:<action>`).

**Text fallback path (always available):**

- Every prompt includes a `requestCode` (6-char alphanumeric). Guardians can reply with `<requestCode> approve` or `<requestCode> reject` on any channel. The instruction saying so travels only in the card's `plainTextFallback`, which a transport appends when it sends text without buttons; composed copy and `questionText` never carry it.
- `access_request` prompts carry the request-code verify/trust/reject/block directive in the card's `plainTextFallback`, appended by a transport only when it sends text without buttons; the `"open invite flow"` phrase for starting the Trusted Contacts invite flow stays in the text on every surface because nothing offers a button for it.
- `pending_question` prompts (voice-originated) support `<requestCode> <your answer>` for free-text answers.
- The `routeGuardianReply` router processes text replies through a priority-ordered pipeline: callback parsing -> request code parsing -> a bare answer to the one pending question -> an explicit approve or reject phrase -> NL classification (channels only). All paths converge on `applyGuardianDecision`.

**Shared type system:** `GuardianDecisionPrompt` and `GuardianDecisionAction` (in `src/runtime/guardian-decision-types.ts`) define the structured prompt model. `buildOneTimeDecisionActions()` returns the approve-once and reject pair; `access_request` cards use the introduction actions (trust, verify code, leave unverified, block), which the primitive refuses for any other kind. `buildPlainTextFallback()` generates parser-compatible text instructions. Channel adapters map these to channel-specific formats via `toApprovalActionOptions()` in `channel-approval-types.ts`.

**Key source files:**

| File                                           | Purpose                                                                                             |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `src/approvals/guardian-decision-primitive.ts` | `applyGuardianDecision` and scoped grant minting                                                    |
| `src/runtime/guardian-decision-types.ts`       | Prompt and action types, `buildOneTimeDecisionActions`, `buildPlainTextFallback`                    |
| `src/runtime/routes/guardian-action-routes.ts` | HTTP route handlers for `GET /v1/guardian-actions/pending` and `POST /v1/guardian-actions/decision` |
| `src/runtime/channel-approval-types.ts`        | Channel-facing approval action types and `toApprovalActionOptions` bridge                           |

### Guardian Request System

The guardian request system provides a channel-agnostic, unified domain for all guardian approval and question flows: a single source of truth that works identically for voice calls, messaging channels, and the app.

**Architecture layers:**

1. **Gateway-owned domain (single source of truth):** All guardian requests — tool approvals, pending questions, access requests — are persisted in the gateway's `guardian_requests` table, with per-surface delivery records in `guardian_request_deliveries` (`gateway/src/db/guardian-request-store.ts`). Each request has a unique caller-supplied ID, a short human-readable request code, and a status that follows a CAS (compare-and-swap) lifecycle: `pending` -> `approved` | `denied` | `expired` | `cancelled`. The daemon reads and writes requests exclusively through the `guardian_requests_*` IPC client (`src/channels/gateway-guardian-requests.ts`).

2. **Unified apply primitive (single write path):** `applyGuardianDecision()` in `src/approvals/guardian-decision-primitive.ts` is the single write path for all guardian decisions. It enforces identity validation and expiry checks, then commits through the gateway's `guardian_requests_decide`: the status CAS and any ACL outcome (member activation/seed/block, outbound-session mint) execute in one gateway transaction, so an approved request can never exist without its ACL write. Daemon-domain side effects (resolver dispatch, scoped grant minting, notifications) run after a successful decide. All callers (HTTP API, inbound channel router, desktop session) route decisions through this function.

3. **Shared reply router (priority-ordered routing):** `routeGuardianReply()` in `src/runtime/guardian-reply-router.ts` provides a single entry point for all inbound guardian reply processing across channels. It routes through a priority-ordered pipeline: (a) deterministic callback parsing (button presses with `apr:<requestId>:<action>`), (b) request code parsing (6-char alphanumeric prefix), (c) a bare answer to the one pending question or an explicit approve/reject phrase, (d) NL classification via the conversational approval engine, for channel replies only. All decisions flow through `applyGuardianDecision`.

4. **Deterministic API (prompt listing and decision endpoints):** API clients use `GET /v1/guardian-actions/pending` and `POST /v1/guardian-actions/decision`. The list covers requests raised in the conversation and requests delivered to it.

5. **Buttons first, text fallback:** All request kinds (`tool_approval`, `pending_question`, `access_request`) are rendered as structured button cards in the guardian's app conversations. Each card also carries deterministic text fallback instructions (request-code-based directives, and for `access_request` the "open invite flow" phrase) in its `plainTextFallback`, appended by a transport only when it sends text without buttons, so text-based channels and manual fallback always work without the instructions duplicating the buttons. Code-only messages (just a request code without decision text) return clarification instead of auto-approving. Disambiguation with multiple pending requests stays fail-closed: no auto-resolve when the target is ambiguous.

**Resolver registry:** Kind-specific resolvers (`src/approvals/guardian-request-resolvers.ts`) handle side effects after CAS resolution. Built-in resolvers: `tool_approval` (channel/desktop approval path), `pending_question` (voice call question path), and `access_request` (trusted-contact verification session creation). New request kinds register resolvers without touching the core primitive.

**Expiry:** the daemon's 60-second sweep (`src/runtime/routes/guardian-expiry-sweep.ts`) lists a bounded batch of past-deadline pending requests (`guardian_requests_list_expired_pending`, read-only), fans out card withdrawal + requester notices per row, and only then confirms each with the per-request `guardian_requests_expire` CAS, so a lost response or crash leaves the row listed for the next round; interaction-bound kinds (`tool_approval`, `pending_question`) are expired at daemon boot via `guardian_requests_expire_interaction_bound` since they die with the in-memory pending-interactions map, and the boot call never touches persistent kinds. `src/calls/guardian-action-sweep.ts` sends the guardian-facing expiry notices for voice questions.

**Key source files:**

| File                                                | Purpose                                                                       |
| --------------------------------------------------- | ----------------------------------------------------------------------------- |
| `src/channels/gateway-guardian-requests.ts`         | Typed IPC client for the gateway-owned request/delivery lifecycle             |
| `gateway/src/approvals/guardian-request-service.ts` | Gateway service: create/reads/decide (CAS + ACL outcome in one transaction)   |
| `src/approvals/guardian-decision-primitive.ts`      | Decision primitive: `applyGuardianDecision` + scoped grant minting            |
| `src/approvals/guardian-request-resolvers.ts`       | Resolver registry: kind-specific daemon side-effect dispatch after the decide |
| `src/runtime/guardian-reply-router.ts`              | Shared inbound router: callback -> code -> NL classification pipeline         |
| `src/runtime/routes/guardian-action-routes.ts`      | HTTP endpoints for prompt listing and decision submission                     |
| `src/runtime/routes/guardian-expiry-sweep.ts`       | Request expiry sweep (gateway CAS + daemon fan-out)                           |

### Outbound Channel Verification (HTTP Endpoints)

Channel verification is initiated through gateway HTTP endpoints (which forward to runtime handlers). This enables chat-first verification where the assistant guides the user through channel verification setup via normal conversation.

**HTTP Endpoints:**

| Endpoint                                   | Method | Description                                                                                                                                                                                                                                                                                               |
| ------------------------------------------ | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/v1/channel-verification-sessions`        | POST   | Create a verification session. If `destination` is provided, starts outbound verification; if `purpose: "trusted_contact"` with `contactChannelId`, starts trusted contact verification; otherwise creates an inbound challenge. Body: `{ channel?, destination?, rebind?, purpose?, contactChannelId? }` |
| `/v1/channel-verification-sessions/resend` | POST   | Resend the verification code for an active outbound session. Body: `{ channel }`                                                                                                                                                                                                                          |
| `/v1/channel-verification-sessions`        | DELETE | Cancel all active sessions (inbound + outbound) for a channel. Body: `{ channel }`                                                                                                                                                                                                                        |
| `/v1/channel-verification-sessions/revoke` | POST   | Cancel all active sessions and revoke the guardian binding. Body: `{ channel? }`                                                                                                                                                                                                                          |
| `/v1/channel-verification-sessions/status` | GET    | Check guardian binding status. Query: `?channel=<channel>`                                                                                                                                                                                                                                                |

All endpoints are JWT-authenticated via `Authorization: Bearer <jwt>`. Skills and user-facing tooling should target the gateway URL (default `http://localhost:7830`), not the runtime port.

**Shared Business Logic:**

The HTTP route handlers (`channel-verification-routes.ts`) delegate to action functions in `verification-outbound-actions.ts`. This module contains transport-agnostic business logic for starting, resending, and cancelling outbound verification flows on every channel that supports them. It returns `OutboundActionResult` objects that the transport layer maps to the HTTP response format.

**Chat-First Orchestration Flow:**

1. The user asks the assistant (in app chat) to set up channel verification.
2. The conversational routing layer detects the verification-setup intent and loads the `guardian-verify-setup` skill via `skill_load`.
3. The skill guides the assistant through collecting the channel and destination, then runs the `assistant channel-verification-sessions` CLI, which uses the same session API.
4. The assistant relays verification status (code sent, resend available, expiry) back to the user conversationally.
5. On the channel side, the verification code arrives (a message or a voice call) and the recipient enters it to complete the binding.

**Key Source Files:**

| File                                                | Purpose                                                                                                              |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `src/runtime/verification-outbound-actions.ts`      | Shared business logic for start/resend/cancel outbound verification                                                  |
| `src/runtime/routes/channel-verification-routes.ts` | HTTP route handlers for unified verification session API (`/v1/channel-verification-sessions`, `/revoke`, `/status`) |
| `skills/guardian-verify-setup/SKILL.md`             | Catalog skill that teaches the assistant how to run channel verification in chat                                     |

**Guardian-Only Tool Invocation Gate:**

Channel verification control-plane endpoints (`/v1/channel-verification-sessions/*`) are protected by a deterministic gate in `src/tools/tool-approval-handler.ts`, which runs before any tool executes. It checks whether the call targets a verification endpoint and whether the turn's trust class carries the `canUseVerificationControlPlane` capability (`src/runtime/capabilities.ts`). Anyone else gets a denial that explains the restriction.

The policy is implemented in `src/tools/verification-control-plane-policy.ts`, which inspects tool inputs (bash commands, URLs) for verification endpoint paths. This is a defense-in-depth measure: even if the model tries to call verification endpoints for someone who is not the guardian, the gate blocks it.

The `guardian-verify-setup` skill is the exclusive handler for channel verification intents in the system prompt. Other skills (e.g., `phone-calls`) hand off to `guardian-verify-setup` rather than orchestrating verification directly.

### Guardian Question Timeout & Expiry Lifecycle

Guardian requests (tool approvals, access requests, voice ASK_GUARDIAN questions) live in the gateway's `guardian_requests` / `guardian_request_deliveries` tables and carry an `expiresAt` timestamp. Two paths retire a request the guardian never answered, and all user-facing copy on those paths is LLM-generated (never hardcoded strings) to maintain a natural, conversational tone across voice and text channels.

**Voice consultation timeout:** When a voice call's ASK_GUARDIAN consultation times out before the guardian responds, the call controller expires the request via the gateway (`guardian_requests_expire` — deliveries expire with it), sends expiry notices to every surface the approval card reached (vellum conversations get an assistant message; external channels get a direct channel reply), and injects a `[GUARDIAN_TIMEOUT]` instruction so the model apologizes to the caller and offers a message or callback on the next voice turn.

**Background expiry sweep:** Independent of any active call, a 60-second sweep lists pending guardian requests past their `expiresAt` (`guardian_requests_list_expired_pending`), runs the side effects per row (withdrawing the approval cards on every surface, notifying the requester, releasing any in-memory pending interaction), and then confirms each with the per-request `guardian_requests_expire` CAS; a decision arriving past the deadline loses to expiry atomically, since the decide CAS guards on `expires_at`.

**Generated messaging requirement:** All user-facing copy in the guardian timeout/expiry path is generated through the `guardian-action-message-composer.ts` composition system, which uses a 2-tier priority chain: (1) daemon-injected LLM generator for natural, varied text; (2) deterministic fallback templates for reliability. No hardcoded user-facing strings exist in the flow files outside of internal log messages and LLM-instruction prompts. A guard test (`guardian-action-no-hardcoded-copy.test.ts`) enforces this invariant.

**Key source files:**

| File                                              | Purpose                                                                                                                                                   |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/channels/gateway-guardian-requests.ts`       | Gateway-backed guardian-request client: typed wrappers over the `guardian_requests_*` IPC routes that own request/delivery state and expiry               |
| `src/runtime/routes/guardian-expiry-sweep.ts`     | Periodic 60s sweep: bounded expired-pending list, per-row card-withdrawal, requester-notice, and pending-interaction fan-out, then per-request expire CAS |
| `src/calls/call-controller.ts`                    | Voice timeout handling: expires the request, sends expiry notices, injects `[GUARDIAN_TIMEOUT]` instruction for the generated voice response              |
| `src/calls/guardian-action-sweep.ts`              | Expiry notice delivery to guardian destinations (vellum conversation message or direct channel reply)                                                     |
| `src/runtime/guardian-action-message-composer.ts` | 2-tier text generation: daemon-injected LLM generator with deterministic fallback templates                                                               |

### WhatsApp Channel (Meta Cloud API)

The WhatsApp channel enables inbound and outbound messaging via the Meta WhatsApp Business Cloud API. It follows the standard ingress/egress pattern with Meta's HMAC-SHA256 signature validation (`X-Hub-Signature-256`).

**Ingress** (`GET /webhooks/whatsapp` — verification, `POST /webhooks/whatsapp` — messages):

1. **Webhook verification**: Meta sends a `GET` with `hub.mode=subscribe`, `hub.verify_token`, and `hub.challenge`. The gateway compares `hub.verify_token` against the `webhook_verify_token` credential and echoes `hub.challenge` as plain text.
2. On `POST`, the gateway verifies the `X-Hub-Signature-256` header (HMAC-SHA256 of the raw request body using the `app_secret` credential). Fail-closed: a request is rejected with 500 when no app secret is configured, and with 403 when the signature does not match.
3. **Normalization**: Text and media messages (image, audio, video, document, sticker) from `messages` change fields are forwarded. Delivery receipts, read receipts, and unsupported message types (contacts, location) are silently acknowledged with `{ ok: true }`. Media attachments are downloaded from the WhatsApp Cloud API, uploaded to the runtime attachment store, and their IDs are passed alongside the message content.
4. **`/new` command**: When the message body is `/new` (case-insensitive), the gateway resolves routing, resets the conversation, and sends a confirmation message without forwarding to the runtime.
5. The payload is normalized into a `GatewayInboundEvent` with `sourceChannel: "whatsapp"` and `conversationExternalId` set to the sender's WhatsApp phone number (E.164).
6. WhatsApp message IDs are deduplicated via `StringDedupCache` (24-hour TTL).
7. The gateway marks each inbound message as read (best-effort, fire-and-forget).
8. The event is forwarded to the runtime via `POST /channels/inbound` with WhatsApp-specific transport hints and a `replyCallbackUrl` of `<gatewayInternalBaseUrl>/deliver/whatsapp`. The gateway serves no route at that path: the daemon uses the URL only to address the reply (see Egress).

**Egress** (daemon WhatsApp transport, `src/messaging/providers/whatsapp/`):

1. Replies, approval prompts, and proactive sends go out through the daemon's `whatsappTransport` (`transport.ts`), which calls the Meta Cloud API itself. `isDirectDelivery()` in `src/messaging/providers/index.ts` resolves the `/deliver/whatsapp` callback URL to this transport through `channelForCallback()` (`src/messaging/providers/callback-routing.ts`), so the daemon never posts back to the gateway or dials the URL's host and port. The gateway's own replies to invite and verification codes it intercepts at ingress reach this transport the same way: `deliverVerificationReply` (`gateway/src/verification/reply-delivery.ts`) hands the reply and the inbound message's callback URL to the daemon's IPC-only `deliver_gateway_reply` method (`src/ipc/routes/channel-reply-ipc-routes.ts`), which resolves the transport from that URL.
2. `api.ts` reads `phone_number_id` and `access_token` from the secure store and sends through the Cloud API `/{phoneNumberId}/messages` endpoint.
3. `send.ts` splits text into 4096-character chunks, preferring newline and then whitespace boundaries.
4. An approval prompt renders as an interactive message with up to three reply buttons whose ids follow the shared `apr:<requestId>:<action>` convention. When the cap forces a cut, the reject and block actions are kept. The gateway normalizes the guardian's `button_reply` back into callback data on ingress.
5. Attachments up to 25 MB are uploaded to the Cloud API media endpoint and sent as image, video, or document messages. Any that fail are listed in a follow-up text notice.

The gateway sends only its own notices to WhatsApp (the `/new` confirmation and routing-rejection notices), through `gateway/src/whatsapp/send.ts`.

**Required credentials** (credential vault, `whatsapp` service):

- `phone_number_id`: the numeric WhatsApp Business phone number ID from Meta
- `access_token`: System User or temporary access token
- `app_secret`: app secret for webhook signature verification
- `webhook_verify_token`: token for the Meta webhook subscription handshake

The daemon reads `phone_number_id` and `access_token` to send. The gateway reads all four: the last two for ingress, and the first two for its own notices.

**Limitations**: Contacts and location message types are acknowledged but not forwarded.

**Channel Readiness**: The channel readiness HTTP endpoints (`GET /v1/channels/readiness`, `POST /v1/channels/readiness/refresh`) backed by `ChannelReadinessService` in `src/runtime/channel-readiness-service.ts` provide a unified readiness subsystem for all channels. Each channel registers a `ChannelProbe` that runs synchronous local checks (credential presence, ingress config) and optional async remote checks, cached for `REMOTE_TTL_MS`. The service registers its built-in probes at the bottom of the module. The GET endpoint returns cached snapshots; the refresh endpoint invalidates the cache first. Unknown channels return `unsupported_channel`. Route handlers live in `src/runtime/routes/channel-readiness-routes.ts`.

### Slack Channel (Socket Mode)

The Slack channel provides text-based messaging via Slack's Socket Mode API. Unlike other channels that use HTTP webhooks, Slack uses a persistent WebSocket connection managed by the gateway — no public ingress URL is required. The assistant-side manages credential storage and validation through HTTP config endpoints.

**Control-plane endpoints** (`/v1/integrations/slack/channel/config`):

| Endpoint                                | Method | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/v1/integrations/slack/channel/config` | GET    | Returns current config status: `hasBotToken`, `hasAppToken`, `hasUserToken`, `connected`, plus workspace metadata (`teamId`, `teamName`, `botUserId`, `botUsername`)                                                                                                                                                                                                                                                                                              |
| `/v1/integrations/slack/channel/config` | POST   | Validates and stores credentials. Body: `{ botToken?: string, appToken?: string, userToken?: string }`                                                                                                                                                                                                                                                                                                                                                            |
| `/v1/integrations/slack/channel/config` | DELETE | Clears all Slack channel credentials (bot, app, and user tokens) from secure storage and credential metadata. The `credentials delete` route handles `slack_channel`/`user_token` like any other credential except that it skips the OAuth teardown, so removing just the user token leaves the channel's connection (run on the bot + app tokens) intact. `clearSlackUserToken` is the surgical user-token-only helper used internally by Slack config handling. |

All endpoints are JWT-authenticated via `Authorization: Bearer <jwt>`.

**Credential storage pattern:**

Both tokens are stored in the secure key store (CES credential store with encrypted file fallback):

| Secure key                            | Content                                                                                                                                        |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `credential/slack_channel/bot_token`  | Slack bot token (used for `chat.postMessage` and `auth.test`)                                                                                  |
| `credential/slack_channel/app_token`  | Slack app token (`xapp-...`, used for Socket Mode `apps.connections.open`)                                                                     |
| `credential/slack_channel/user_token` | Optional. Slack user OAuth token (`xoxp-...`). Enables reading channels and DMs the bot isn't a member of (for triage). Never used for writes. |

Workspace metadata (team ID, team name, bot user ID, bot username) is stored as JSON in the credential metadata store under `('slack_channel', 'bot_token')`.

**Read/write auth split:** The Slack adapter (`src/messaging/providers/slack/adapter.ts`) caches read and write auth separately. Reads (`listConversations`, `getHistory`, replies, search, `users.info`) prefer the user token when present via `getReadAuth()` — giving visibility into channels and DMs the bot hasn't been invited to. Writes (`postMessage`, `markRead`, and any future state-changing calls) always use the bot token via `getWriteAuth()` so posts come from the bot identity, never the user's. When no user token is stored, reads fall back to the bot token (unchanged legacy behavior).

**Workspace-consistency invariant:** The user token and bot token must be for the same Slack workspace. `setSlackChannelConfig` enforces this by calling `auth.test` on each token and comparing the returned `team_id`; if the user token's workspace does not match an already-stored bot token's workspace, the user token is rejected and not stored.

**Token validation via `auth.test`:**

When a bot token is provided via `POST /v1/integrations/slack/channel/config`, the handler calls `POST https://slack.com/api/auth.test` with the token before storing it. A successful response yields workspace metadata (`team_id`, `team`, `user_id`, `user`) that is persisted alongside the token. If `auth.test` fails, the token is rejected and not stored.

The app token is validated by format only — it must start with `xapp-`.

**Connection status:**

Both `GET` and `POST` endpoints report `connected: true` only when both `hasBotToken` and `hasAppToken` are true. The `POST` endpoint additionally returns a `warning` field when only one token is stored, describing which token is missing.

**Key source files:**

| File                                               | Purpose                                                         |
| -------------------------------------------------- | --------------------------------------------------------------- |
| `src/daemon/handlers/config-slack-channel.ts`      | Business logic for get/set/clear Slack channel config           |
| `src/runtime/routes/integrations/slack/channel.ts` | HTTP route handlers for `/v1/integrations/slack/channel/config` |

### Trusted Contact Access (Channel-Agnostic)

External users who are not the guardian can gain access to the assistant through a guardian-mediated verification flow. The flow works the same way on every channel.

**Full design doc:** [`docs/trusted-contact-access.md`](docs/trusted-contact-access.md)

**Flow summary:**

1. Someone unknown messages the assistant on any channel, and the gateway stamps the message with an `unknown` trust verdict.
2. The runtime's ACL stage (`src/runtime/routes/inbound-stages/acl-enforcement.ts`) refuses the message, and `src/runtime/access-request-helper.ts` files an `access_request` with the gateway and emits `ingress.access_request` to the guardian.
3. The guardian decides with a card button or a text reply. Every answer goes through `applyGuardianDecision`: verify with a code, trust directly, leave unverified, or block.
4. When the guardian asks for a code, the gateway mints an identity-bound verification session in the same transaction as the decision, and the guardian passes the code to the requester out-of-band.
5. The requester sends the code. The gateway intercepts it, checks the identity binding, consumes the session once, and activates the contact channel.
6. The ACL accepts the messages that follow.

**Channel-agnostic design:** The entire flow operates on abstract `ChannelId` and `actorExternalId`/`conversationExternalId` fields (DB column names `externalUserId`/`externalChatId` are unchanged). Identity binding adapts per channel: Telegram uses chat IDs, voice uses E.164 phone numbers, HTTP API uses caller-provided identity. A requester who cannot send a code back, such as a bot, is trusted directly when the guardian approves; a caller is activated during the call.

**Notification signals:** The flow emits signals at each lifecycle transition via `emitNotificationSignal()`:

- `ingress.access_request` — unknown contact denied, guardian notified
- `ingress.trusted_contact.guardian_decision` — the guardian's verdict (the payload's `decision` field carries approved/denied; exactly one lifecycle signal fires per denial)
- `ingress.trusted_contact.verification_sent` — code created and delivered (stands in for `guardian_decision` on approve so the pipeline doesn't announce approval before verification)
- `ingress.trusted_contact.activated` — requester verified, contact active

**HTTP API (for management):**

| Endpoint                                 | Method | Description                                                      |
| ---------------------------------------- | ------ | ---------------------------------------------------------------- |
| `/v1/contacts`                           | GET    | List contacts (filterable by role, search by query/channel/etc.) |
| `/v1/contacts`                           | POST   | Create or update a contact                                       |
| `/v1/contacts/:id`                       | GET    | Get a contact by ID                                              |
| `/v1/contacts/merge`                     | POST   | Merge two contacts                                               |
| `/v1/contact-channels/:contactChannelId` | PATCH  | Update a contact channel's status/policy                         |

**Key source files:**

| File                                                   | Purpose                                                                                                  |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `src/runtime/routes/inbound-stages/acl-enforcement.ts` | Refuses senders the gateway verdict does not admit                                                       |
| `src/runtime/access-request-helper.ts`                 | Files the access request and notifies the guardian                                                       |
| `src/approvals/guardian-request-resolvers.ts`          | `accessRequestResolver`: turns the guardian's answer into the gateway ACL outcome                        |
| `src/runtime/channel-verification-service.ts`          | Verification session lifecycle, identity binding, rate limiting                                          |
| `src/runtime/routes/contact-routes.ts`                 | HTTP/IPC handlers for contacts, channels, and invites (invite ops relay to gateway IPC)                  |
| `src/runtime/invite-service.ts`                        | Daemon-owned invite presentation (share link, guardian instruction) over gateway-minted invites          |
| `src/contacts/contact-store.ts`                        | Contact read queries — lookup, search, list, and channel operations                                      |
| `src/channels/gateway-guardian-requests.ts`            | Client for the gateway's guardian requests                                                               |
| `src/channels/gateway-verification-sessions.ts`        | Client for the gateway's verification sessions, which `gateway/src/verification/session-service.ts` owns |
| `src/config/bundled-skills/contacts/SKILL.md`          | Unified skill for contact management, access control, and invite links                                   |

### Guardian-Initiated Invite Links

A complementary access-granting flow where the guardian proactively creates a shareable invite link rather than waiting for an unknown user to request access. Telegram invites are links, phone invites are codes tied to a number, and the other channels use a numeric code the invitee sends to the assistant.

**Three-layer architecture:**

```
┌─────────────────────────────────────────────────────────────┐
│  Conversational orchestration (bundled contacts skill)      │
│  Teaches the assistant to create, list and revoke invites   │
│  through the assistant CLI                                  │
├─────────────────────────────────────────────────────────────┤
│  Channel adapters (channel-invite-transport.ts)             │
│  Registry of per-channel adapters, all methods optional:    │
│  • buildShareLink → { url, displayText }                    │
│  • extractInboundToken → token | undefined                  │
│  • resolveChannelHandle → bot handle, address or number     │
├─────────────────────────────────────────────────────────────┤
│  Core redemption engine (gateway-native)                    │
│  gateway/src/verification/invite-redemption.ts              │
│  Token/code validation, expiry, use-count, channel-match    │
│  enforcement, atomic claim, gateway ACL activation          │
│  Returns: InviteRedemptionOutcome (discriminated union)     │
│  Daemon mirrors contact info via the invite_redeemed event  │
└─────────────────────────────────────────────────────────────┘
```

**Invite link flow (Telegram):**

1. The guardian asks the assistant to create an invite.
2. The assistant loads the bundled `contacts` skill.
3. The skill runs `assistant contacts invites create`; the daemon relays the mint to the gateway (`invites_create` IPC), which writes the canonical `ingress_invites` row, then the daemon's Telegram transport adapter builds a deep link: `https://t.me/<bot>?start=iv_<token>`.
4. Guardian shares the link with the invitee out-of-band.
5. Invitee clicks the link, opening Telegram which sends `/start iv_<token>` to the bot.
6. The gateway intercepts the `/start iv_<token>` message at ingress (before any daemon forwarding) and redeems the token against its canonical `ingress_invites` row.
7. The gateway's redemption engine validates, activates the channel in the gateway ACL, and notifies the daemon (`invite_redeemed`) to mirror the contact info locally.
8. A deterministic welcome message is delivered to the invitee (bypasses the LLM pipeline).

**Token prefix convention:** The `iv_` prefix distinguishes invite tokens from `gv_` (guardian verification) tokens. Both use the same Telegram `/start` deep-link mechanism but are routed to different handlers.

**Inbound intercept points:** Invite token/code extraction runs at gateway ingress for non-member senders, before ACL denial, so valid invites short-circuit the contact check. The engine handles: (a) unknown contacts — the invite creates their first channel record; (b) inactive contacts (revoked) — the invite reactivates them; blocked channels are never reactivated.

**Channels:** adapters live in `src/runtime/channel-invite-transports/`. Telegram builds and reads `t.me` deep links, and needs its bot username from credential metadata or config. Voice redeems an identity-bound code during call setup. Slack, Discord, email and WhatsApp adapters only resolve the handle, address or number the invitee writes to; the invitee then sends the code there.

### Voice Invite Flow (invite_redemption)

Voice invites use a short numeric code (6 digits) instead of a URL token. The guardian creates an invite bound to the invitee's E.164 phone number; the invitee redeems it by entering the code during an inbound voice call.

**Creation flow:**

1. Guardian creates a voice invite via `POST /v1/contacts/invites` with `sourceChannel: "phone"` and `expectedExternalUserId` (E.164 phone).
2. The daemon relays the mint to the gateway (`invites_create` IPC), which generates a cryptographically random numeric code and stores only its SHA-256 hash on the canonical `ingress_invites` row.
3. The one-time plaintext `voiceCode` is returned in the creation response. The raw token is NOT returned for voice invites — redemption uses the identity-bound code flow exclusively.
4. Guardian communicates the code to the invitee out-of-band.

**Call-time redemption subflow (`invite_redemption`):**

1. Unknown caller dials in. The media-stream server resolves trust from the gateway trust verdict (a missing/failed verdict denies fail-closed). Caller is `unknown`, no pending guardian challenge.
2. `routeSetup` asks the gateway for the active voice invite bound to the caller's phone number (`get_active_voice_invite` IPC via `calls/gateway-invite-reader.ts`; fail-soft — any gateway failure falls through to the unverified path).
3. If an active, non-expired invite exists, the `CallSetupFlow` runs the `invite_redemption` sub-flow (collecting the code via DTMF or spoken digits) and prompts the caller with personalized copy: `Welcome <friend-name>. Please enter the 6-digit code that <guardian-name> provided you to verify your identity.`
4. The gateway's `redeem_voice_invite` engine validates: identity match, code hash match, expiry, use count. On success, the phone channel is activated in the gateway ACL and the call transitions to the normal call flow.
5. On invalid/expired code, the caller hears deterministic failure copy: `Sorry, the code you provided is incorrect or has since expired. Please ask <guardian-name> for a new code. Goodbye.` and the call ends immediately.

**Security invariants:**

- The plaintext voice code is returned exactly once at creation time and never stored.
- Voice invites are identity-bound: `expectedExternalUserId` must match the caller's E.164 number. An attacker with the code but the wrong phone number cannot redeem.
- Failure responses are intentionally generic (`invalid_or_expired`) to prevent oracle attacks.
- Blocked contacts cannot bypass the guardian's explicit block via invite redemption.

**Key source files:**

| File                                                      | Purpose                                                                                                                                |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `gateway/src/verification/invite-redemption.ts` (gateway) | Core redemption engine + gateway-ingress token/code intercept — validation, atomic claim, ACL activation, discriminated-union outcomes |
| `src/runtime/channel-invite-transport.ts`                 | Transport adapter registry and the `ChannelInviteAdapter` contract (`channel-invite-types.ts`)                                         |
| `src/runtime/channel-invite-transports/telegram.ts`       | Telegram adapter — `t.me/<bot>?start=iv_<token>` deep links, `/start iv_<token>` extraction                                            |
| `src/runtime/channel-invite-transports/voice.ts`          | Voice transport adapter — code-based redemption metadata                                                                               |
| `src/runtime/invite-instruction-generator.ts`             | Wording of the instructions the guardian passes on                                                                                     |
| `src/runtime/invite-service.ts`                           | Daemon-owned invite presentation (share link, guardian instruction, channel handle) over gateway-minted invites                        |
| `src/runtime/routes/contact-routes.ts`                    | HTTP/IPC invite handlers — relay mint/list/revoke/redeem to the gateway's invite IPC routes                                            |
| `src/calls/call-setup-flow.ts`                            | Transport-agnostic call setup flow — `invite_redemption` sub-flow (always-on canonical behavior)                                       |
| `src/calls/gateway-invite-reader.ts`                      | Gateway IPC read of the active voice invite for a caller identity                                                                      |

### Voice Inbound Security Model (Canonical)

The voice inbound security model determines how unknown callers are handled when they dial in. Three paths exist, evaluated in priority order by `routeSetup` (`call-setup-router.ts`) when the media-stream session starts. All guardian decisions route through `applyGuardianDecision` in the guardian request system.

**Decision tree for inbound unknown callers:**

```
Unknown caller dials in
        |
        v
gateway trust verdict → trustClass
        |
        ├── guardian / trusted_contact → normal call flow
        ├── blocked → immediate denial + disconnect
        ├── policy: deny → immediate denial + disconnect
        |
        └── unknown (no binding) ──┐
                                   |
              ┌────────────────────┼──────────────────────┐
              |                    |                       |
    pendingChallenge?     activeVoiceInvite?       no invite, no challenge
              |                    |                       |
              v                    v                       v
    Guardian verification   Invite redemption     Name capture +
    (DTMF/speech code)     (personalized code)   guardian approval wait
```

**Path 1: Voice invite code redemption (guardian-initiated)**

The guardian proactively creates a voice invite bound to the caller's E.164 phone number. When the unknown caller dials in and has an active, non-expired invite, the setup flow enters the `invite_redemption` sub-flow with personalized prompts using the friend's and guardian's names. This is always-on canonical behavior (no feature flag). See [Voice Invite Flow](#voice-invite-flow-invite_redemption) above.

**Path 2: Live in-call guardian approval (friend-initiated)**

When no invite exists and no pending guardian challenge is active, the setup flow enters the name capture + guardian approval wait flow:

1. The setup flow transitions to `capturing_name` state and prompts the caller for their name with a timeout.
2. On name capture, `notifyGuardianOfAccessRequest` creates a guardian request (`kind: 'access_request'`) in the gateway and notifies the guardian via the notification pipeline.
3. The setup flow hands off to a `GuardianWaitController` (`awaiting_guardian_decision`), which speaks hold messaging and heartbeat updates while polling the request status via the gateway client.
4. The guardian approves or denies via any channel (Telegram, desktop). All decisions route through `applyGuardianDecision`, which commits via `guardian_requests_decide` and dispatches daemon side effects to the `access_request` resolver in `guardian-request-resolvers.ts`.
5. On approval: the decide transaction activates the caller as a trusted contact (sets channel `status: 'active'`, `policy: 'allow'` in the gateway ACL), the poll detects the approved status, and the setup flow completes into the normal call flow with the caller's guardian context updated.
6. On denial or timeout: the caller hears a denial message and the call ends.

**Path 3: Inbound guardian verification (pending challenge)**

When a pending voice guardian challenge exists (`getPendingSession`), the caller enters the DTMF/speech verification flow to complete an outbound-initiated guardian binding. This path is for guardian identity verification, not trusted-contact access.

**Decision routing:**

All guardian decisions for voice access requests flow through:

- `applyGuardianDecision` (guardian request system; commits via the gateway's `guardian_requests_decide`)
- `accessRequestResolver` in `guardian-request-resolvers.ts` (kind-specific daemon side effects)
- For voice approvals: an `activate_member` ACL outcome inside the decide transaction (no verification session needed since the caller is already on the line)
- For text-channel access requests: a `mint_outbound_session` outcome mints the 6-digit verification session inside the decide transaction

**Key source files:**

| File                                           | Purpose                                                                                |
| ---------------------------------------------- | -------------------------------------------------------------------------------------- |
| `src/calls/call-setup-router.ts`               | Inbound call decision tree (`routeSetup`)                                              |
| `src/calls/call-setup-flow.ts`                 | Name capture, verification, and invite sub-flows over the media-stream transport       |
| `src/calls/guardian-wait-controller.ts`        | Guardian approval wait — hold messaging, heartbeats, poll/timeout                      |
| `src/runtime/access-request-helper.ts`         | Creates the access request in the gateway and notifies the guardian                    |
| `src/approvals/guardian-decision-primitive.ts` | `applyGuardianDecision` — unified decision primitive                                   |
| `src/approvals/guardian-request-resolvers.ts`  | `access_request` resolver — voice direct activation, text-channel verification session |
| `src/runtime/trust-verdict-consumer.ts`        | Gateway verdict → caller trust classification (`actorTrustContextFromVerdict`)         |
| `src/channels/gateway-guardian-requests.ts`    | Gateway client for request persistence and the atomic decide                           |

### Speech-to-Text (STT) Boundaries

Audio-to-text conversion occurs in six distinct runtime boundaries, each with its own provider model and adapter layer. The `services.stt` config block is the single source of truth for STT provider selection across assistant, client, live voice, and telephony boundaries.

**Per-consumer roles:** `services.stt.provider` (plus that provider's `services.stt.providers.<id>.model` family) is the global selection. `services.stt.roles.<role>` overrides it for one consumer, naming a `{provider, model?}` pair; an unset role falls back to the global. Roles exist because capability is per boundary while the global is not: the Flux family streams but has no batch endpoint, so a global set to it breaks file transcription and telephony at the same moment it improves live voice. A role names the consumer rather than the boundary, because one telephony call resolves a streaming transcriber and a batch fallback within the same session.

| Role        | Consumers                                                                                                                       | Boundaries required           |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `liveVoice` | `src/live-voice/live-voice-session.ts`, `src/live-voice/live-voice-credential-preflight.ts`                                     | streaming                     |
| `telephony` | `src/calls/media-stream-stt-session.ts` (streaming dial and batch fallback)                                                     | streaming + batch + telephony |
| `dictation` | `/v1/stt/stream` (`src/runtime/http-server.ts`), `POST /v1/stt/transcribe`, `src/plugin-api/transcription-session.ts`           | streaming + batch             |
| `watch`     | `/v1/watch/stream` (`src/runtime/routes/watch-routes.ts`)                                                                       | streaming                     |
| `batch`     | inbound audio (`routes/inbound-stages/transcribe-audio.ts`), `POST /v1/stt/transcribe-file`, media-processing/transcribe skills | batch                         |

Roles are defined in `src/stt/roles.ts`: `STT_ROLE_REQUIREMENTS` declares each role's boundaries, `sttSelectionForRole()`/`sttCatalogKeyForRole()` perform the lookup, and `sttRoleCapabilityGap()` states why a pair cannot serve a role. Selection is resolved inside `resolveBatchTranscriber()`/`resolveStreamingTranscriber()`, so a caller passes `role` and nothing else. Capability is checked against the **resolved catalog row** (`sttCatalogKeyFor(provider, model)`), not the bare provider id, since `deepgram` batches and `deepgram` running `flux` does not. Validation is fail-closed: `services.stt.roles` rejects an incapable pair at config parse time rather than substituting a working provider at dial time. Telephony and live-voice preflight, the dictation session label, and the telephony language pin all read their own role, so what preflight judges is what the session dials.

**Provider catalog model:** The daemon's canonical provider catalog (`src/providers/speech-to-text/provider-catalog.ts`) is the single source of truth for all STT provider metadata — credential mappings, supported boundaries, telephony mode, conversation streaming mode, and client-facing display metadata (names, hints, setup mode, credentials guide). Native clients fetch provider metadata at launch via `GET /v1/stt/providers`. To add a new provider, follow the checklist in `docs/stt-provider-onboarding.md`.

**Boundary overview:**

| Boundary                     | Runtime                                             | Provider (current)                                                                      | Adapter module                                                                                                                                                                                                                                             | Caller                                                  |
| ---------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| **Telephony (media-stream)** | Daemon process (Twilio Media Streams WebSocket)     | `telephony` role, else `services.stt.provider`                                          | `src/calls/media-stream-stt-session.ts`, `src/providers/speech-to-text/resolve.ts`, streaming provider adapters                                                                                                                                            | `src/calls/media-stream-server.ts`                      |
| **Daemon batch**             | Daemon process (REST API to provider)               | `batch` role, else `services.stt.provider`                                              | `src/stt/daemon-batch-transcriber.ts`                                                                                                                                                                                                                      | `src/runtime/routes/inbound-stages/transcribe-audio.ts` |
| **Conversation streaming**   | Daemon process (WebSocket-based)                    | `dictation` role, else `services.stt.provider`                                          | `src/stt/stt-stream-session.ts`, `src/providers/speech-to-text/deepgram-realtime.ts`, `src/providers/speech-to-text/google-gemini-live-stream.ts`, `src/providers/speech-to-text/openai-whisper-stream.ts`, `src/providers/speech-to-text/xai-realtime.ts` | Web/Electron dictation client via gateway WS proxy      |
| **Live voice channel**       | Assistant process (gateway-authenticated WebSocket) | `liveVoice` role, else `services.stt.provider`                                          | `src/runtime/http-server.ts`, `src/live-voice/live-voice-session-manager.ts`, `src/live-voice/live-voice-session.ts`, `src/providers/speech-to-text/resolve.ts`, streaming provider adapters                                                               | Web/Electron live voice client via `/v1/live-voice`     |
| **Client service-first**     | Web/Electron via gateway → daemon                   | `dictation` (transcribe) / `batch` (transcribe-file) role, else `services.stt.provider` | `src/runtime/routes/stt-routes.ts`                                                                                                                                                                                                                         | Web/Electron dictation and voice clients                |

**Telephony boundary (media-stream):**

Every phone call connects over Twilio Media Streams: the voice webhook emits `<Connect><Stream>` TwiML pointing to the gateway's media-stream proxy, and the daemon performs both STT and TTS itself — Twilio only carries mu-law audio frames. The `<Stream url="...">` encodes `callSessionId` and auth `token` as **URL path segments** (e.g. `.../media-stream/<callSessionId>/<token>`) because Twilio Media Streams does not reliably preserve query parameters across the WebSocket upgrade. The gateway extracts metadata from path segments (with query-parameter fallback for backward compatibility) and proxies raw audio frames to the daemon.

Transcription mode is selected once per session in `media-stream-stt-session.ts`:

- **Streaming** (default): when `calls.voice.telephonyStreaming` is enabled and the `telephony` role resolves a streaming transcriber (`resolveStreamingTranscriber({ role: "telephony" })`), inbound audio is decoded (mu-law → PCM16, resampled 8 kHz → 16 kHz) and fed to the provider's realtime adapter. Replies trigger only on utterance-boundary finals (for Deepgram, `speech_final`/`UtteranceEnd`, never mid-sentence `is_final` segments), and barge-in fires from local energy VAD, never from transcriber partials. Interim `partial` events are forwarded to the controller as `handleCallerPartial`: they commit nothing and start no turn, they are never persisted and never reach a setup flow, and they exist so a boundary the front door held mid-thought can be replayed on the caller's newest words rather than only the ones the provider has finalized. While something is interruptible (an assistant turn in flight, thinking or speaking, or a completed turn's tail still playing from Twilio's buffer), caller speech arms the shared sustained-speech barge-in guard (`src/calls/barge-in-guard.ts`, the same accounting live voice uses: speech accumulates toward 250 ms, short gaps are tolerated, a run that is mostly silence resets) and every inbound frame feeds it; outside that window the guard is dropped, so the caller's own utterance never carries into a turn that starts before the local VAD ends it. Only a fired guard reaches `CallController.handleBargeIn`, which interrupts a turn in either phase and ignores an idle controller (the playing tail is cleared instead).
- **Batch fallback**: otherwise the session segments turns with the energy-based `MediaTurnDetector` and transcribes each completed turn via the same role's batch API. Both halves of a call read the `telephony` role, which is why a role names its consumer rather than a boundary.

Every phone turn runs the same two-leg triage as live voice through `startVoiceTurn` (`src/calls/voice-session-bridge.ts`): `call-controller.ts` opens on a toolless front-door leg (`routingLeg: "front-door"`, the `voiceFrontDoor` call site) and drives it through the shared `createFrontDoorLegCoordinator` (`src/calls/voice-leg-coordinator.ts`), which reads the stream through the verdict machine and sequences the hand-off (pause narration, abort the leg, resolve and speak the bridge, mark it as the floor holder, start the escalated leg pinned to the conversation's own model, re-arm narration); each driver supplies only a host for how text and the bridge are spoken, how a leg is started or aborted, and (live voice only) the speculative hold and commit. A leg that carries the caller's own words is also the turn's endpoint decision, so it is taught the hold verdict: silence alone cannot tell a finished sentence from a thinking pause, and answering a fragment makes the rest of the sentence read as a barge-in that interrupts the assistant's own reply. On a hold the leg is discarded (its persisted user row rolled back through the handle's `discard`), the floor goes straight back to the caller, and the words are carried into their next final so the whole sentence is judged together. If no next words arrive, a replay timer (`voice.frontModel.endpointExtensionMs`) answers the sentence as it stands; any partial re-arms that timer and the next final cancels it. A partial also stretches the wait to at least `calls.voice.utteranceEndMs` plus a margin, because the provider still owes a final for those words and that final is the better boundary: racing it would ask the same words twice, once on the interim guess and once on the committed text. Reaching the timer with a partial outstanding therefore means no final is coming, so the interim text rides along as the only record of what the caller said. `voice.frontModel.endpointMaxExtensions` caps consecutive holds per sentence, after which the leg must answer. Openers, instructions, and other assistant-initiated turns are never dispatched that way. The controller also passes the bridge's turn callbacks (tool activity is recorded as `tool_use_started` / `tool_use_completed` call events, persisted row ids ride the `assistant_spoke` event), `launchedAtMs` for dispatch timing, and a `voiceTelemetry` bag keyed by the call session with a `phone_inbound` / `phone_outbound` entry. Both drivers share the spoken progress narration cadence (`src/calls/voice-progress-cadence.ts`, tuned by `voice.frontModel.progress`): the cadence owns the tool-activity log, the triggers (an ops burst, a long operation completing, a full interval of audible silence with news, the `maxSilenceMs` heartbeat) and the generated or static phrase, while each driver supplies its own view of audible silence (live voice from its TTS queue and playback-tail estimate; the media-stream transport from `isPlaybackIdle()` and a running sum of sent frame durations) and how to speak a phrase.

Both drivers also share the per-turn latency marks (`src/calls/voice-metrics.ts`). The controller opens a turn's marks when it dispatches, seeded with when the caller's transcript arrived and when the provider first had interim words for that same utterance, and stamps the leg dispatch, the first assistant delta, the first audible audio, a barge-in, an endpoint hold, and how the turn settled. A held turn settles as `endpoint_hold` and hands both seeds to the turn that finally answers, so the caller's wait is still measured from the moment they stopped talking. Live voice streams a snapshot to its client on every mark; a call has no client on the line, so the aggregate is logged once per turn, cancelled turns included. Each call also records a `phone_call_started` / `phone_call_ended` pair on the onboarding telemetry substrate (`src/telemetry/phone-call-funnel.ts`), written by the call store at session creation and at the single terminal status transition: duration is the gap between the two rows, and a call that took no caller turn carries why on the end row (it never connected, or it did and nobody spoke).

A credential preflight (`resolveTelephonyCredentialReadiness()` in `src/calls/telephony-credential-preflight.ts`) gates every call: it requires a credentialed, telephony-capable STT provider **and** a media-stream-playable TTS provider (the configured one or a credentialed playable fallback). Inbound calls that fail the preflight receive `<Say>` setup-required copy plus `<Hangup/>` instead of a doomed stream; outbound placement fails before dialing via `preflightVoiceIngress()` with the same user-facing message.

Key modules:

| Module                                              | Purpose                                                                                               |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `src/calls/twilio-routes.ts`                        | Voice webhook handler; generates `<Connect><Stream>` TwiML, enforces the inbound credential preflight |
| `src/calls/telephony-credential-preflight.ts`       | Combined STT + TTS credential-readiness resolver                                                      |
| `src/calls/media-stream-parser.ts`                  | Twilio Media Streams protocol parser                                                                  |
| `src/calls/voice-metrics.ts`                        | Per-turn latency marks, shared with live voice                                                        |
| `src/calls/media-turn-detector.ts`                  | Energy-based VAD turn detector for raw audio (batch mode)                                             |
| `src/calls/media-stream-stt-session.ts`             | STT session — streaming/batch mode selection and transcription via `services.stt`                     |
| `src/calls/media-stream-audio-transcode.ts`         | Mu-law ↔ PCM16 codecs and resampling                                                                  |
| `src/calls/call-transport.ts`                       | Transport interface decoupling CallController from wire protocol                                      |
| `src/calls/media-stream-output.ts`                  | Output adapter for sending TTS audio back via Media Streams                                           |
| `src/calls/media-stream-server.ts`                  | WebSocket server binding media-stream lifecycle to call sessions and setup flows                      |
| `gateway/src/http/routes/twilio-media-websocket.ts` | Gateway WebSocket proxy for Media Streams frames                                                      |

Guard tests in `__tests__/twilio-routes-twiml.test.ts` and `__tests__/twilio-routes.test.ts` assert that every supported STT provider yields `<Connect><Stream>` TwiML for both inbound and outbound calls.

To add a new telephony STT provider: declare `telephonyMode` and `supportedBoundaries` on the provider's catalog entry in `provider-catalog.ts`. The telephony capability resolver (`resolveTelephonySttCapability()`) reads these fields plus credential availability from the catalog — no per-provider routing maps exist.

**Daemon batch boundary:**

The daemon transcribes audio attachments (e.g. voice messages from channel inbound) by calling a provider's REST API directly.

- `src/stt/types.ts` defines provider-agnostic domain types: `BatchTranscriber` interface, `SttTranscribeRequest`, `SttTranscribeResult`, `SttError` with normalized categories (`auth`, `rate-limit`, `timeout`, `invalid-audio`, `provider-error`), and `SttProviderId` / `SttBoundaryId` discriminants.
- `createDaemonBatchTranscriber()` in `src/stt/daemon-batch-transcriber.ts` is the factory that returns a `BatchTranscriber` backed by the configured STT provider (selected via `services.stt.provider` or a role). Returns `null` when no API key is available for the selected provider. `normalizeSttError()` maps raw provider errors to `SttError` categories.
- `resolveBatchTranscriber()` in `src/providers/speech-to-text/resolve.ts` is the credential-aware entry point — it reads the configured provider from `services.stt`, resolves the corresponding API key from the secure key store, and delegates to the factory.
- `tryTranscribeAudioAttachments()` in `src/runtime/routes/inbound-stages/transcribe-audio.ts` is the callsite that uses the facade for channel audio attachment transcription.

To add a new daemon batch STT provider, follow the full checklist in `docs/stt-provider-onboarding.md` — it covers the daemon catalog, type registration, config schema, adapter wiring, credential plumbing, client catalog, and parity tests.

**Conversation streaming boundary:**

Real-time message dictation in the app uses a WebSocket-based streaming STT path. When the provider the `dictation` role resolves to supports conversation streaming (determined by the `conversationStreamingMode` field in the provider catalog), native clients open a WebSocket session through the gateway to the daemon's `/v1/stt/stream` endpoint. The daemon resolves a `StreamingTranscriber` for that provider and streams partial/final transcript events back to the client in real time.

Each provider that advertises a conversation streaming mode in the catalog ships an adapter implementing the `StreamingTranscriber` interface from `src/stt/types.ts`. The catalog (`src/providers/speech-to-text/provider-catalog.ts`) is the source of truth for which providers are streaming-capable; `resolveStreamingTranscriber()` maps each to its adapter:

| Provider           | Adapter                                                     | Mode                | Mechanism                                                                                                                                                                                                                             |
| ------------------ | ----------------------------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Deepgram**       | `src/providers/speech-to-text/deepgram-realtime.ts`         | `realtime-ws`       | Opens a WebSocket to Deepgram's `/v1/listen` endpoint, forwards raw PCM audio, normalizes Deepgram's `is_final`/`speech_final` semantics into `partial`/`final` events.                                                               |
| **Deepgram Flux**  | `src/providers/speech-to-text/deepgram-flux-realtime.ts`    | `realtime-ws`       | Opens a WebSocket to Deepgram's `/v2/listen` conversational endpoint. The model decides turn boundaries, so the adapter also emits `turn-start`, `eager-turn-end`, `turn-resumed`, and `turn-end`. Streaming only, no batch endpoint. |
| **Google Gemini**  | `src/providers/speech-to-text/google-gemini-live-stream.ts` | `realtime-ws`       | Opens a bidirectional streaming session against Gemini's Live API (`ai.live.connect`), forwards PCM audio frames, and normalizes `serverContent.inputTranscription` events into `partial`/`final` events.                             |
| **Vellum managed** | `src/providers/speech-to-text/vellum-managed-realtime.ts`   | `realtime-ws`       | Wraps the Deepgram adapter and dials the gateway speech relay (`/v1/speech/stt/stream`) instead of Deepgram directly; both relay legs speak Deepgram's wire protocol, and the model is pinned server-side.                            |
| **xAI**            | `src/providers/speech-to-text/xai-realtime.ts`              | `realtime-ws`       | Opens a WebSocket to `wss://api.x.ai/v1/stt` and normalizes xAI's `transcript.partial`/`transcript.done` payloads into `partial`/`final` events.                                                                                      |
| **OpenAI Whisper** | `src/providers/speech-to-text/openai-whisper-stream.ts`     | `incremental-batch` | Whisper exposes no streaming endpoint, so the shared `incremental-batch-stream.ts` strategy re-transcribes an accumulating buffer and diffs successive results into `partial`/`final` events.                                         |

**Provider-specific behavior differences:**

- **Deepgram (`realtime-ws`)**: True WebSocket streaming with sub-second partial latency. Emits `partial` events for `is_final: false` frames and `final` events for `is_final: true` frames. Supports backpressure (drops audio frames when `bufferedAmount > 1 MiB`). Sends `CloseStream` message on stop with a 5-second grace period for the provider to flush remaining finals. Inactivity timeout: 30 seconds (provider-side hang detection). Connect timeout: 10 seconds. Auth errors map to close codes 1008/4001; rate limits to 1013.
- **Deepgram Flux (`realtime-ws`)**: The model owns turn detection, so the adapter carries no endpointing heuristics and exposes no `finalizeUtterance`: callers feature-detect it and fall back to `stop()`. It emits the four turn-boundary events alongside transcripts, where `eager-turn-end` is a speculative end-of-turn that a later `turn-resumed` retracts or a `turn-end` confirms. Streaming only: batch callers get a diagnostic naming `deepgram` as the batch-capable provider on the same credential.
- **Google Gemini (`realtime-ws`)**: WebSocket-backed Live API session. Partials are emitted as Gemini streams `inputTranscription.text` fragments; a `final` is emitted when the server signals `generationComplete` or `turnComplete`. On `stop()`, the adapter sends `audioStreamEnd: true` and waits up to a 5-second grace window for the server to flush remaining transcription before force-closing. Inactivity timeout: 30 seconds. Connect timeout: 10 seconds. Close codes 1008/4001 map to `auth`; 1013 maps to `rate-limit`; other codes map to `provider-error`. The model's own text turn is suppressed via a silent system instruction so we only pay for transcription.

**Session lifecycle (daemon side):**

1. Client opens a WebSocket to `/v1/stt/stream` with required query parameter `mimeType` and optional `provider` and `sampleRate`. The `provider` parameter is optional compatibility metadata: the runtime is config-authoritative and always resolves the streaming transcriber from the `dictation` role (`services.stt.roles.dictation`, else `services.stt.provider`). When a requested provider disagrees with the one that role resolves to, the runtime logs a mismatch warning.
2. `SttStreamSession` (in `src/stt/stt-stream-session.ts`) resolves a `StreamingTranscriber` via `resolveStreamingTranscriber()` from `src/providers/speech-to-text/resolve.ts`, using the dictation role's provider (not the requested one).
3. The transcriber's `start()` method opens the provider session.
4. A `ready` event (with `provider` field) is sent to the client, signaling that audio frames are accepted.
5. Client sends `audio` frames (binary WebSocket frames or base64-encoded JSON) and a `stop` event when recording ends.
6. The transcriber emits transcript events, plus turn-boundary events (`turn-start`, `eager-turn-end`, `turn-resumed`, `turn-end`) from providers that detect them, forwarded to the client as JSON frames with monotonic `seq` numbers.
7. The session closes deterministically on: client disconnect, `stop` event followed by provider `closed`, idle timeout (60 seconds), or runtime shutdown.

**Session lifecycle (client side):**

The web client streaming dictation client lives at `clients/web/src/domains/chat/voice/dictation-stream.ts`; it opens the gateway WebSocket to `/v1/stt/stream`, parses `partial`/`final` frames, and reports failures so the caller can fall back to batch transcription. Before opening a session the client checks the configured provider's `conversationStreamingMode` from the `GET /v1/stt/providers` API. When the stream delivers at least one `final` event and has not failed, the streaming final text is used directly; otherwise the batch STT path (`clients/web/src/domains/chat/voice/stt-api.ts`) provides the fallback.

**Fallback semantics:**

The conversation streaming path degrades gracefully to the existing batch STT path:

1. **Unsupported provider** (a hypothetical provider with `conversationStreamingMode: "none"`): The client checks streaming availability (the configured provider's `conversationStreamingMode` from `GET /v1/stt/providers`) before attempting a streaming session. When unavailable, recording proceeds with the batch-only flow (no WebSocket is opened). On the daemon side, if a streaming session is somehow opened for an unsupported provider, the session sends an `error` event followed by `closed` and closes the socket with code 1000.
2. **Connection failure** (network error, gateway down, auth failure): The streaming client reports the failure to its caller, which marks the stream as failed and falls through to batch STT resolution when recording stops.
3. **Mid-session provider error** (provider WebSocket disconnect, timeout, rate limit): The daemon session emits an `error` event (with a normalized `SttErrorCategory`) followed by `closed`. The client marks the stream as failed and defers to batch STT.
4. **Missing credentials**: `resolveStreamingTranscriber()` returns `null` when the API key is not configured. The session sends an `error`+`closed` pair and the client falls back to batch.

**Error category mapping:**

| Category         | Deepgram close codes | Google Gemini close codes            | Client action                      |
| ---------------- | -------------------- | ------------------------------------ | ---------------------------------- |
| `auth`           | 1008, 4001           | 1008, 4001                           | Mark stream failed; batch fallback |
| `rate-limit`     | 1013                 | 1013                                 | Mark stream failed; batch fallback |
| `timeout`        | N/A (inactivity)     | N/A (inactivity)                     | Mark stream failed; batch fallback |
| `provider-error` | All other codes      | All other codes / Live session error | Mark stream failed; batch fallback |

**Key source files:**

| File                                                          | Purpose                                                                                                                                               |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/stt/types.ts`                                            | `StreamingTranscriber` interface, `SttStreamClientEvent`/`SttStreamServerEvent` discriminated unions, `ConversationStreamingMode` type                |
| `src/stt/stt-stream-session.ts`                               | Runtime session orchestrator: lifecycle management, idle timeout, event forwarding with `seq` ordering                                                |
| `src/providers/speech-to-text/deepgram-realtime.ts`           | Deepgram realtime-ws adapter: WebSocket to Deepgram `/v1/listen`, `is_final`/`speech_final` normalization                                             |
| `src/providers/speech-to-text/google-gemini-live-stream.ts`   | Google Gemini realtime-ws adapter: bidirectional Live API session, `serverContent.inputTranscription` normalization                                   |
| `src/providers/speech-to-text/provider-catalog.ts`            | Provider catalog with `conversationStreamingMode` per entry (`realtime-ws`, `incremental-batch`, `none`)                                              |
| `src/providers/speech-to-text/resolve.ts`                     | `resolveStreamingTranscriber()`: credential-aware factory for streaming adapters; `resolveConversationStreamingSttCapability()`: capability validator |
| `src/runtime/http-server.ts`                                  | Runtime WebSocket upgrade handler for `/v1/stt/stream`, session registry (`activeSttStreamSessions`), graceful shutdown                               |
| `gateway/src/http/routes/stt-stream-websocket.ts`             | Gateway WebSocket proxy: authenticates client, opens upstream WS to daemon with service token                                                         |
| `clients/web/src/domains/chat/voice/dictation-stream.ts`      | Web streaming dictation client: WebSocket session, event parsing, failure reporting                                                                   |
| `clients/web/src/domains/chat/voice/voice-recording-store.ts` | Web voice recording state: streaming/batch priority, fallback on failure                                                                              |

**Live voice channel boundary:**

The local live voice channel uses a single gateway-authenticated WebSocket at `/v1/live-voice`. Native clients connect to the gateway route, the gateway validates an actor token, mints a gateway service token, and opens an upstream WebSocket to the assistant runtime route. Both text control frames and binary audio frames are proxied opaquely by `gateway/src/http/routes/live-voice-websocket.ts`; `gateway/src/index.ts` dispatches `open`, `message`, and `close` callbacks to that handler before the generic runtime proxy fallback.

The assistant runtime route lives in `src/runtime/http-server.ts`. It mirrors the STT streaming security posture: direct access must come from private-network peers/origins, and authenticated deployments require the gateway service token. The runtime parses JSON frames with `parseLiveVoiceClientTextFrame()`, parses binary frames with `parseLiveVoiceBinaryAudioFrame()`, and routes accepted sessions through `LiveVoiceSessionManager`. The V1 manager owns a single-active-session lock and returns a `busy` frame for concurrent sessions.

The assistant-side live voice module is intentionally bounded under `src/live-voice/`:

| File                            | Boundary                                                                                                                                                    |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `protocol.ts`                   | Provider-agnostic client/server frame types, validation, binary audio parsing, and monotonic server-frame sequencing                                        |
| `live-voice-session-manager.ts` | Single-active-session lock, session factory context, and dispatch/release lifecycle                                                                         |
| `live-voice-session.ts`         | Session orchestration: streaming STT, push-to-talk release, voice turn bridge callbacks, assistant text deltas, TTS, archive, metrics, interrupt, and close |
| `live-voice-tts.ts`             | Streaming TTS helper that resolves `services.tts`, requires `TtsProvider.synthesizeStream()`, and forwards audio chunks as `tts_audio` frames               |
| `live-voice-archive.ts`         | Audio artifact creation/linking for user utterance and assistant response message IDs                                                                       |
| `src/calls/voice-metrics.ts`    | Shared per-session and per-turn latency marks; live voice emits each snapshot as a `metrics` frame, phone calls log the per-turn aggregate                  |

Live voice STT uses the same `resolveStreamingTranscriber()` path as conversation streaming, dialed with the provider the `liveVoice` STT role resolves to after managed-speech defaulting (`resolveEffectiveSpeechProviders`, see `config/managed-speech-defaults.ts`). For V1 latency-sensitive behavior, that provider must resolve to a `daemon-streaming` transcriber whose catalog entry has `conversationStreamingMode: "realtime-ws"` and usable credentials. Providers that only support batch or incremental-batch transcription remain valid for other voice surfaces, but do not satisfy live voice's streaming STT requirement.

Live voice TTS uses `streamLiveVoiceTtsAudio()` and the TTS provider that `resolveEffectiveSpeechProviders` settles on (the configured `services.tts.provider`, or the managed `vellum` provider when the configured one has no usable credentials). The selected provider must be registered, catalog-compatible, and expose `capabilities.supportsStreaming` plus `synthesizeStream()`. Providers whose catalog entry advertises `supportsStreaming` satisfy this requirement; a buffered-only provider would remain available for buffered message playback or other supported surfaces, but live voice reports a TTS error instead of silently falling back to buffered playback.

The `voiceFrontDoor` prompt skips current-turn legacy and v3 memory retrieval, while prior frozen memory cards and static memory context remain available. The front-door rule escalates rather than guessing when required personal context is absent. The escalated leg runs the ordinary memory pipeline against the latest visible caller prompt before the quality model, with low selector effort. This keeps memory work off the front-door TTFT path without cross-leg speculative state.

V1 is local/gateway-scoped. Managed/cloud WebSocket proxy support, cross-region routing, and p50/p95 latency guarantees are out of scope for this version. Metrics frames expose timing data for measurement, but the architecture does not promise a hard latency SLO.

**Client service-first boundary:**

All product-facing dictation and voice-streaming paths use a service-first STT strategy. Clients record audio, encode it to WAV, and POST it through the gateway to the daemon's `POST /v1/stt/transcribe` endpoint. The daemon resolves the `dictation` role's provider through `resolveBatchTranscriber()` and returns the transcribed text. `POST /v1/stt/transcribe-file` resolves the `batch` role the same way.

- The client receives a typed result: the text, or an error with a normalized `SttFailureReason` (`stt-api.ts`).
- The gateway proxies the request via assistant-scoped path rewriting: `/v1/assistants/:id/stt/transcribe` is rewritten to `/v1/stt/transcribe` on the daemon.
- `stt-routes.ts` (`src/runtime/routes/stt-routes.ts`) defines the HTTP endpoint, validates the audio payload, and delegates to `resolveBatchTranscriber()`.

The web client implements these flows in `clients/web/src/domains/chat/voice/`: `stt-api.ts` (batch transcribe), `dictation-stream.ts` (streaming dictation), and `voice-recording-store.ts` (recording state, streaming/batch priority, fallback). Push-to-talk dictation and conversation chat capture prefer a streaming final when available and fall back to batch transcription when streaming was not used, failed, or produced no finals.

**Cross-boundary notes:**

- The `services.stt` config block is the single source of truth for STT provider selection across the daemon batch boundary, the conversation streaming boundary, the client service-first boundary, and the telephony boundary. The batch and streaming resolvers (`resolveBatchTranscriber()`, `resolveStreamingTranscriber()`) both read it, taking the caller's `role` override (`services.stt.roles.<role>`) when one is set and the global `services.stt.provider` otherwise, and resolve credentials through the same catalog; the telephony boundary's media-stream STT session uses these same resolvers, selecting streaming vs batch transcription via `resolveStreamingTranscriber()`/`resolveBatchTranscriber()` under the `calls.voice.telephonyStreaming` flag, gated by `resolveTelephonySttCapability()`, while call placement/TwiML is gated by `resolveTelephonyCredentialReadiness()`. The daemon provider catalog (`src/providers/speech-to-text/provider-catalog.ts`) is the authoritative registry of supported providers. Native clients fetch display metadata via `GET /v1/stt/providers`.
- **Spoken language** is a second axis on the same block: `services.stt.language` is read by `resolveStreamingTranscriber()` and `resolveBatchTranscriber()` and forwarded to the adapters that accept one (Deepgram, xAI, and the managed relay, which passes it to Deepgram server-side). Callers may override it per streaming session, but none need to: reading it in the resolvers means every boundary inherits the setting. Gemini and Whisper take no language option and auto-detect natively, so they ignore it. Leaving it unset is **not** auto-detection on Deepgram or the managed relay: Deepgram's default is English, so non-English speech transcribes as English-sounding nonsense. `"multi"` selects code-switching across the languages in `DEEPGRAM_MULTI_LANGUAGE_CODES`, the mode to use when a speaker mixes languages inside one utterance. When the user brings their own Deepgram key, **any** configured language, not just `"multi"`, also pins the model the language rosters were verified against, because the adapter default supports only a subset; `deepgramLanguageOptions()` owns that pairing so every call site inherits it, and leaving the language unset keeps the default model with no language param. `"multi"` is never forwarded to xAI (it is not a BCP-47 code; xAI auto-handles multilingual audio). The managed relay pins its own model and allowlists `language`, so streaming needs no platform-side change; managed **batch** goes through the platform speech proxy, which accepts no language parameter, so forwarding it there is deferred pending a platform-side change.
- Conversation streaming does not replace the client service-first batch path. When streaming is available, it runs concurrently during recording and provides real-time partials and finals. The batch path remains the fallback for providers that do not support streaming, when streaming fails mid-session, or when streaming produces no final transcript.
- Credential mapping is catalog-driven: `provider-secret-catalog.ts` derives STT API-key provider names from the daemon catalog via `listCredentialProviderNames()`, deduplicating against the LLM/search provider list. Adding a provider to the catalog automatically includes its credential name in `API_KEY_PROVIDERS`.
- Terminology: "STT", "transcription", and "speech recognition" all refer to the same operation (converting audio to text).
- **Onboarding**: For a step-by-step guide to adding a new STT provider, see `docs/stt-provider-onboarding.md`.

### On-Demand Home Content Generation

LLM-generated content shown by clients (personalized home greeting, suggested prompts, conversation starters) is produced on demand, never at daemon startup or on unconditional timers.

**Data flow (home greeting + suggested prompts):**

1. **Read** — `GET /v1/home/feed` reads both caches synchronously: the greeting from `memory_checkpoints` (`home:greeting:*`, 4-hour TTL, busted when identity files change) and suggested prompts from `memory_checkpoints` (`home:suggested_prompts:*`, 4-hour TTL, invalidated on OAuth connect/disconnect). When a cache is empty the handler falls back to a time-of-day greeting and an empty prompt list.
2. **Revalidate** — The same GET fires `revalidateHomeContentInBackground()` (`src/home/home-content-refresh.ts`) fire-and-forget. It is single-flight (concurrent GETs share one run) and each refresher no-ops while its cache is fresh, so generation happens at most once per TTL window — and only when a user actually views Home.
3. **Notify** — When fresh content lands, the coordinator publishes a `home_feed_updated` event; connected clients refetch the feed and the personalized content swaps in.

Conversation starters follow the same pattern via `GET /v1/conversation-starters`, which enqueues a `generate_conversation_starters` memory job when the starter set is stale (cooldown-gated, deduped against in-flight jobs).

**Key source files:**

| File                                                | Purpose                                                                  |
| --------------------------------------------------- | ------------------------------------------------------------------------ |
| `src/home/home-content-refresh.ts`                  | Single-flight on-demand revalidation coordinator + SSE notify            |
| `src/home/home-greeting.ts`                         | Greeting generation (BTW side-chain, `homeGreeting` call site)           |
| `src/home/home-greeting-cache.ts`                   | Checkpoint-backed greeting cache with identity-hash invalidation         |
| `src/home/suggested-prompts.ts`                     | Prompt generation + checkpoint-backed cache + OAuth invalidation         |
| `src/runtime/routes/home-feed-routes.ts`            | `GET /v1/home/feed` — cached read + fire-and-forget revalidation trigger |
| `src/runtime/routes/conversation-starter-routes.ts` | On-demand starter refresh via memory job enqueue                         |

---

### Assistant Feature Flags — Resolver and Enforcement Points

The assistant feature-flag resolver (`src/config/assistant-feature-flags.ts`) is the canonical module for determining whether an assistant feature flag is enabled. It loads default values from the unified registry at `meta/feature-flags/feature-flag-registry.json` (bundled copy at `src/config/feature-flag-registry.json`) and resolves the effective state for each declared assistant-scope flag. Assistant feature flags are declaration-driven assistant-scoped booleans that can gate any assistant behavior; skill availability is one consumer.

**Canonical key format:** Simple kebab-case (e.g., `contacts`, `browser`).

**Resolution priority** (highest wins):

1. Override values from the gateway, read over its IPC socket and cached (`src/config/feature-flag-cache.ts`)
2. Defaults registry `defaultEnabled` — from the unified registry (`meta/feature-flags/feature-flag-registry.json`, filtered to `scope: "assistant"`)
3. `false` — unknown/undeclared flags with no override fail closed

**Storage:** The gateway owns the overrides: it stores them in `feature-flags.json` in its security directory and serves them through its `/v1/feature-flags` API (see [`gateway/ARCHITECTURE.md`](../gateway/ARCHITECTURE.md)). When they change, it emits `feature_flags_changed` over IPC and the daemon (`src/ipc/gateway-flag-listener.ts`) refreshes its cache, so a change takes effect on the next tool resolution or conversation.

**Public API:**

- `isAssistantFeatureFlagEnabled(key, config)` — full resolver with the canonical key
- `skillFlagKey(skill)` — takes a skill object (anything with a `featureFlag` field) and returns the canonical flag key (`string`) if the skill declares a `featureFlag` in its SKILL.md frontmatter, or `undefined` if it does not (in `config/skill-state.ts`)

**Skill-gating guarantee:** Skill feature-flag gating is **opt-in**: only skills whose SKILL.md frontmatter contains a `featureFlag` field are gated. Skills without the field are always available regardless of feature flag state. For skills that declare a `featureFlag`, when the corresponding flag is OFF the skill is unavailable everywhere — it cannot appear in client UIs, model context, or runtime tool execution. This is enforced at six independent points:

| Enforcement Point                | Module                                                                        | Effect                                                                                                                                                                                                      |
| -------------------------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Client skill list**         | `resolveSkillStates()` in `config/skill-state.ts`                             | Skills with flag OFF are excluded from the resolved list returned to clients. The skill never appears in the client.                                                                                        |
| **2. Capability memory seeding** | `seedSkillGraphNodes()` in `plugins/defaults/memory/graph/capability-seed.ts` | Skills with flag OFF are excluded from capability memory seeding. The model cannot discover them via semantic recall.                                                                                       |
| **3. `skill_load` tool**         | `skillLoadTool` in `tools/skills/load.ts`                                     | If the model attempts to load a flagged-off skill by name, the tool returns an error: `"skill is currently unavailable (disabled by feature flag)"`.                                                        |
| **4. Runtime tool projection**   | `projectSkillTools()` in `daemon/conversation-skill-tools.ts`                 | Even if a skill was previously active in a session (has `<loaded_skill>` markers in history), the per-turn projection drops it when the flag is OFF. Already-registered tools are unregistered.             |
| **5. Included child skills**     | `skillLoadTool` in `tools/skills/load.ts`                                     | When a parent skill includes children via the `includes` directive, each child is independently checked against its feature flag. Flagged-off children are silently excluded from the loaded skill content. |
| **6. Skill install gate**        | `installSkill()` in `daemon/handlers/skills.ts`                               | When a client requests skill installation, the function checks the skill's feature flag before proceeding. If the flag is OFF, the install is rejected with an error.                                       |

All six enforcement points derive the flag key via `skillFlagKey(skill)` — which returns `undefined` for ungated skills, short-circuiting the check — and then call `isAssistantFeatureFlagEnabled(flagKey, config)` for consistency.

Guard tests enforce the key format and check that every literal key reference is declared in the unified registry.

**Key source files:**

| File                                                   | Purpose                                                                                                                                                                   |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/config/assistant-feature-flags.ts`                | Canonical resolver: `isAssistantFeatureFlagEnabled()`, registry loader                                                                                                    |
| `src/config/skill-state.ts`                            | `skillFlagKey(skill)` — returns canonical flag key for skills with a `featureFlag` frontmatter field, `undefined` otherwise; `resolveSkillStates()` — enforcement point 1 |
| `src/plugins/defaults/memory/graph/capability-seed.ts` | `seedSkillGraphNodes()` — enforcement point 2                                                                                                                             |
| `src/tools/skills/load.ts`                             | `skillLoadTool`: enforcement points 3 and 5                                                                                                                               |
| `src/daemon/conversation-skill-tools.ts`               | `projectSkillTools()` — enforcement point 4                                                                                                                               |
| `src/config/schema.ts`                                 | `AssistantConfig` Zod schema (does not hold feature flag values)                                                                                                          |
| `src/daemon/handlers/skills.ts`                        | `listSkills()` — uses `resolveSkillStates()` for client responses; `installSkill()` — enforcement point 6                                                                 |
| `meta/feature-flags/feature-flag-registry.json`        | Unified feature flag registry (repo root) — all declared flags with scope, label, default values, and descriptions                                                        |
| `src/config/feature-flag-registry.json`                | Bundled copy of the unified registry for compiled binary resolution                                                                                                       |

---

## Data Persistence — Where Everything Lives

```mermaid
graph LR
    subgraph "Credential Store"
        K1["API Key<br/>service: vellum-assistant<br/>account: anthropic<br/>stored via CES"]
        K2["Credential Secrets<br/>key: credential/{service}/{field}<br/>stored via secure-keys.ts<br/>(encrypted file fallback)"]
    end

    subgraph "$VELLUM_WORKSPACE_DIR/data/db/assistant.db (SQLite + WAL)"
        direction TB
        CONV["conversations<br/>───────────────<br/>id, title, timestamps<br/>token counts, estimated cost<br/>context_summary (compaction)<br/>conversation_type: 'standard' | 'background' | 'scheduled'"]
        MSG["messages<br/>───────────────<br/>id, conversation_id (FK)<br/>role: user | assistant<br/>content: JSON array<br/>created_at"]
        TOOL["tool_invocations<br/>───────────────<br/>tool_name, input, result<br/>decision, risk_level<br/>duration_ms"]
        ATT["attachments<br/>───────────────<br/>mime_type, size_bytes<br/>file_path to the file on disk<br/>Linked to messages via<br/>message_attachments join"]
        SCHED_JOBS["cron_jobs (schedules)<br/>───────────────<br/>Recurring and one-time schedules<br/>cron_expression: cron or RRULE string<br/>schedule_syntax, timezone<br/>mode: notify, execute, script, wake, workflow<br/>routing_intent, next_run_at<br/>source_key: plugin-declared provenance<br/>definition_hash, user_enabled<br/>Drizzle alias: scheduleJobs"]
        SCHED_RUNS["cron_runs (schedule runs)<br/>───────────────<br/>Execution history per schedule<br/>job_id (FK → cron_jobs)<br/>status, duration_ms, output, error<br/>Drizzle alias: scheduleRuns"]
    end

    subgraph "$VELLUM_WORKSPACE_DIR/data/db/assistant-memory.db (SQLite + WAL)"
        direction TB
        SEG["memory_segments<br/>───────────────<br/>Text chunks for retrieval<br/>Linked to messages<br/>token_estimate per segment"]
        SUM["memory_summaries<br/>───────────────<br/>Compressed conversation history"]
        EMB["memory_embeddings<br/>───────────────<br/>Embedding vectors with<br/>provider + model metadata"]
        GRAPH["memory_graph_*<br/>───────────────<br/>Nodes, edges, triggers, edits"]
        JOBS["memory_jobs<br/>───────────────<br/>Async memory task queue"]
    end

    subgraph "$VELLUM_WORKSPACE_DIR/data/db/ (other databases)"
        LOGS["assistant-logs.db<br/>llm_request_logs"]
        TELEMETRY["assistant-telemetry.db<br/>telemetry_events, flush_checkpoints"]
    end

    subgraph "$VELLUM_WORKSPACE_DIR/ (Workspace Files)"
        CONFIG["config files<br/>Hot-reloaded by daemon"]
        QDRANT["data/qdrant/<br/>Qdrant vector index"]
        APPS_STORE["data/apps/<br/>User-created apps and their records"]
        SKILLS_DIR["skills/<br/>managed skill directories<br/>SKILL.md + TOOLS.json + tools/"]
    end

    subgraph "Gateway database (owned by gateway/)"
        GW_DB["contacts, channel identities, invites<br/>trust rules, approval thresholds<br/>guardian requests, verification sessions<br/>actor and refresh token records"]
    end
```

The accessors for the assistant's databases are in `src/persistence/db-connection.ts`. The gateway's tables are in `gateway/src/db/schema.ts`; the assistant reaches them only through the gateway's HTTP and IPC interfaces.

---

## Automatic Done

`src/conversations/auto-archive.ts` runs an opt-in automatic Done sweep after startup recovery, on assistant config or feature-flag invalidation, and hourly. It marks eligible inactive native chats through the existing `archived_at` state. Candidate selection and the conditional update share the same persisted eligibility predicates; runtime checks run synchronously with each conditional write. Explicit reopening records `last_reopened_at` to grant a full inactivity interval.

```mermaid
flowchart LR
    TRIGGER[Startup recovery / config or feature-flag change / hourly timer] --> PAGE[Bounded candidate page]
    PAGE --> GUARDIAN[Read pending guardian requests]
    GUARDIAN --> CHECK[Recheck config and runtime activity]
    CHECK --> CAS[Conditional SQLite Done update]
    CAS --> SYNC[Conversation list and metadata invalidation]
```

Readiness, eligibility, restart behavior, and the gateway snapshot boundary are documented in [Automatic Done](docs/automatic-done.md).

---

## Heartbeats

`src/heartbeat/heartbeat-service.ts` wakes the assistant in the main conversation once it has been quiet for `heartbeat.quietMinutes`. The main conversation is the one bound to the guardian's own iMessage chat. The wake runs in that conversation with its full history and gets only the text of `HEARTBEAT.md`, the time, and the rule for staying silent.

- **When it is due** is worked out on every check from the conversation's last message, so nothing is scheduled or stored. It waits for running turns, subagents and pending wakes.
- **One per user message:** `heartbeat_runs.user_message_id` is unique and written before the wake starts, so a restart neither repeats nor skips one. A run started by hand has no user message.
- **What is sent:** the wake uses `discardUnlessReply` (`src/runtime/agent-wake.ts`). A run that ends with a message is stored with all its steps, and only that message is delivered. A silent run leaves nothing in the conversation or in the harness session.
- **Time limit:** a run is aborted after 5 minutes and sends nothing.

---

## Plugin-Declared Schedules: Declaration → Reconciler → cron_jobs

Plugins contribute recurring schedules as a surface: directories under
`<pluginDir>/schedules/`, each a `<name>/` holding `config.json` plus
exactly one `index.md` (runs as `execute`) or `index.sh` (runs as `script`)
entrypoint. Ambiguity fails closed: a file sitting directly under
`schedules/`, zero/multiple/unsupported entrypoints, and malformed config
produce per-schedule `DeclarationError`s without affecting siblings
(`src/schedule/plugin-schedule-declarations.ts`).

A level-based reconciler (`src/schedule/plugin-schedule-reconciler.ts`)
converges declarations into ordinary `cron_jobs` rows keyed by the nullable
`source_key` column (`plugin:<plugin>/<name>`). Rows with `source_key IS
NULL` are imperative schedules the reconciler never touches. Triggers: a
startup pass in `daemon/lifecycle.ts` (after plugin init, before the
scheduler starts), the end of `reconcilePluginSourcesNow()` in
`plugins/mtime-cache.ts` (install/uninstall/upgrade and sentinel-driven
changes), the plugin enable/disable routes, and a 60s backstop sweep
registered with the HTTP server's background sweeps. The desired set is
gated on activation as well as on what is on disk:
`collectDesiredDeclarations` skips any plugin directory that
`isPluginDirActivated` (`plugins/mtime-cache.ts`) does not report as brought
up in this process, so a directory that merely exists under the plugins root
never arms a row.

Reconcile lag never lets a disabled plugin run. The disable path writes a
`.disabled` sentinel that only a reconcile pass turns into disarmed rows, so
the scheduler re-reads the sentinel at fire time and records a skipped run
instead of executing a claimed row whose plugin is off. Run-now applies the
same boundary through `pluginScheduleSourceAvailable`
(`schedule/plugin-schedule-availability.ts`), which composes the activation
ledger with `declarationExistsOnDisk`. That disk probe also covers a plugin
whose manifest no longer parses, a declaration directory that is gone, and a
plugin root or declaration directory resolving outside the tree it belongs to
(the same `isInsidePluginRoot` containment the loader applies before importing
a plugin). Fire time in the scheduler and the user re-enable path in
`schedule-store.ts` deliberately use the disk probe on its own, because both
can run outside the daemon process, where the activation ledger is empty and
every plugin would read as unactivated. The reconciler's sweep disarms the
rows of a plugin it has not activated within one pass, which bounds what
those disk-only probes can let through.

A declaration that stops parsing keeps its execute row armed on the message
already stored in the row, but disarms its script rows: a script row fires its
entrypoint by absolute path, so leaving it armed would run the very `index.sh`
the parser rejected. Those rows re-arm on the pass after the declaration parses
again.

Ownership boundaries: the reconciler owns definition columns (expression,
timezone, message/script, retry policy, `definition_hash`); the execution
engine owns runtime columns (`next_run_at`, `status`, `last_*`,
`retry_count`) and its latches are never overridden; the user owns
`user_enabled`, a sticky override consulted when computing effective
`enabled`. `definition_hash` is a sha256 over the relPath and bytes of
exactly two files, the declaration's `config.json` and its entrypoint, so
nothing else under `schedules/<name>/` can produce a definition change.
Nothing ever writes to plugin files. Execution itself is
unchanged: declared rows fire through the same `claimDueSchedules` path as
imperative ones.

Consent and surfacing: CLI install/upgrade list declared schedules and
prompt before finalizing; unattended daemon-route installs are covered by
`schedule.declared` arrival notifications, with `schedule.definition_changed`
and `schedule.definition_error` covering upgrades and broken declarations
(events registered in `notifications/signal.ts`, deterministic templates in
`notifications/copy-composer.ts`). Settings routes, CLI, and web render
plugin-sourced rows read-only except the enabled toggle.

---

---

## Client-Server Communication — HTTP + SSE

Clients use HTTP for request/response operations and Server-Sent Events (SSE) for streaming server-to-client events. The runtime HTTP server (`src/runtime/http-server.ts`) listens on `RUNTIME_HTTP_PORT`.

**Client → Server (HTTP POST):** Clients send messages, conversation operations, configuration changes, and approval decisions via HTTP endpoints (e.g., `POST /v1/messages`, `POST /v1/confirm`, `POST /v1/conversations`).

**Server → Client (SSE):** The daemon streams events to clients via `GET /v1/events`. All agent events (text deltas, tool execution, confirmations, conversation state changes) are published through the `assistantEventHub` and delivered as SSE events.

**WebSocket:** Continuous media uses WebSocket upgrades on the same server: phone call media streams, speech-to-text streaming, live voice, watch sessions, and the desktop stream.

---

## Session Errors vs Global Errors

The daemon emits two distinct error message types via SSE:

| Message type         | Scope               | Purpose                                                                                                        | Payload                                                                                              |
| -------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `conversation_error` | Conversation-scoped | Typed, actionable failures during conversation runtime (e.g., provider network error, rate limit, API failure) | `conversationId`, `code` (typed enum), `userMessage`, `retryable`, `debugDetails?`, `errorCategory?` |
| `error`              | Global              | Generic, non-conversation failures                                                                             | `message` (string)                                                                                   |

Conversation-scoped failures use `conversation_error`, whose structured metadata lets the client show the failure in the right conversation and offer the right next step.

### Conversation Error Codes

`ConversationErrorCodeSchema` (`src/api/events/conversation-error.ts`) lists every code. They cover:

- **Provider access**: network failures, rate limits, overload, API errors, billing, missing or invalid keys, and managed usage limits.
- **Request shape**: context too large, image too large, message ordering, web search, and output token limits.
- **Runtime**: aborted or failed processing, critically low disk space, and `UNKNOWN` for anything unrecognized.

### Error Classification

`src/daemon/conversation-error.ts` turns a thrown error into a code, a user-facing message, and a `retryable` flag:

1. **User cancellation**: `isUserCancellation()` recognizes an abort the user asked for. The daemon emits `generation_cancelled` and no `conversation_error`.
2. **Provider setup**: a missing or unresolvable provider connection is recognized before anything else, and the event carries the connection and profile names.
3. **Status code**: a `ProviderError` with a status code is classified by that code, refined by message patterns such as billing, managed usage limits, and context size.
4. **Message patterns**: errors without a status code are matched against known network, rate limit, and API failure text.

Debug details are capped at `MAX_DEBUG_DETAIL_LENGTH`.

### Client Handling

The web client handles the event in `clients/web/src/domains/chat/utils/stream-handlers/error-handlers.ts`: it marks the conversation as not processing, ends the turn, and shows the error in that conversation. Errors that have their own banner, such as billing, do not also show the generic notice (`clients/web/src/domains/chat/utils/error-classification.ts`).

---

## Context Overflow Recovery

The session loop implements a deterministic overflow convergence pipeline that recovers from context-too-large provider rejections without surfacing errors to the user. The pipeline iteratively reduces the context payload until it fits within the provider's limit.

### Self-Compacting Harnesses

Claude and Codex compact their own sessions. The effective context window names the route's `harness` (`src/config/llm-context-resolution.ts`), and `harnessCompacts` (`src/agent/harness-compaction.ts`) decides whether that harness compacts this conversation: only once its own session holds it. A harness that is new to the conversation, or Claude after another model has answered, still has to receive that history in one request, so Vellum's budget gate applies first. While it does, Vellum stays out of the way: the preflight budget check and the overflow recovery pipeline below are disabled, and `maybeCompact` returns nothing (including the wake pre-run check).

When the harness compacts during a foreground turn, `HarnessCompaction` records it and emits the usual compaction events. Claude's summary is saved into canonical history through `applyHarnessSummary` (`src/context/compactor.ts`) without a second summarization call. Codex's is encrypted, so canonical history keeps every message and loses only Vellum's own injected notes, which the next turn sends again. Background wakes do not record harness compactions.

Manual `/compact` and idle compaction run the harness's own compaction, and use Vellum's compactor only when the harness has no session to compact. See [Claude](docs/claude-subscription.md#context-estimation-and-automatic-compaction) and [ChatGPT](docs/chatgpt-subscription.md#compaction) for the details.

### Budget Gate and Rejection Recovery

**Before a provider call:** The agent loop (`src/agent/loop.ts`) estimates the prompt size before calls and after tool rounds, and compares it with a budget derived from `maxInputTokens` and `overflowRecovery.safetyMarginRatio`. Long histories get a wider margin. Over budget, the reducer runs first, which avoids a wasted provider round-trip.

**After a rejection:** If the provider still returns a context-too-large error, the token count it reports corrects the estimator, the reducer moves one step further, and the call is retried.

### Tiered Reduction

`recoverContextOverflow` in `src/plugins/defaults/compaction/window-manager.ts` drives the reducer (`context-overflow-reducer.ts`), one step at a time, each more aggressive than the last:

| Step                    | Effect                                                                                                                     |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Emergency compaction    | Summarizes everything before the most recent tool exchange                                                                 |
| Forced compaction       | Summarizes the full history more aggressively than normal compaction                                                       |
| Tool-result truncation  | Shrinks verbose tool outputs (shell, file reads) across all retained messages                                              |
| Media/file stubbing     | Replaces image and file blocks with text stubs; media in the latest user message is kept as far as the token budget allows |
| Injection downgrade     | Sets `injectionMode` to `"minimal"`, which drops runtime injections to a minimal set                                       |
| Latest-turn compression | Compacts the latest turn itself, subject to the overflow policy below                                                      |

After each step the reducer re-estimates tokens, and the call proceeds once the estimate is within budget. `maxAttempts` bounds the steps between emergency compaction and latest-turn compression.

### Overflow Policy and Latest-Turn Compression

When the other steps are exhausted, `resolveOverflowAction` (`src/plugins/defaults/compaction/overflow-policy.ts`) picks the last action from the config policy for the session type:

| Config policy               | Action                                                  |
| --------------------------- | ------------------------------------------------------- |
| `"summarize"`, `"truncate"` | `auto_compress_latest_turn`: compress without asking    |
| `"drop"`                    | `fail_gracefully`: stop and emit a `conversation_error` |

Compaction is always automatic; the user is not prompted. To opt out of latest-turn compression, set `contextWindow.overflowRecovery.interactiveLatestTurnCompression` to `"drop"`. A turn that still does not fit ends with `BUDGET_YIELD_UNRECOVERED` when latest-turn compression ran, and `CONTEXT_TOO_LARGE` otherwise.

### Config

All overflow recovery settings live under `contextWindow.overflowRecovery` in the assistant config schema, with their defaults in `ContextOverflowRecoveryConfigSchema`:

| Config key                            | Purpose                                                                   |
| ------------------------------------- | ------------------------------------------------------------------------- |
| `enabled`                             | Master switch for the overflow recovery pipeline                          |
| `safetyMarginRatio`                   | Fraction of `maxInputTokens` reserved as safety margin                    |
| `maxAttempts`                         | Maximum middle reducer steps per overflow event                           |
| `interactiveLatestTurnCompression`    | Policy for interactive sessions: `"summarize"`, `"truncate"`, or `"drop"` |
| `nonInteractiveLatestTurnCompression` | Policy for non-interactive sessions: same options                         |

### Key Source Files

| File                                                          | Purpose                                                            |
| ------------------------------------------------------------- | ------------------------------------------------------------------ |
| `src/agent/loop.ts`                                           | Budget gate, rejection handling, retry                             |
| `src/plugins/defaults/compaction/window-manager.ts`           | Drives the reduction steps and latest-turn compression             |
| `src/plugins/defaults/compaction/context-overflow-reducer.ts` | The reduction steps and their cumulative state                     |
| `src/plugins/defaults/compaction/overflow-policy.ts`          | Maps config and interactivity to the last action                   |
| `src/config/schemas/inference.ts`                             | `ContextOverflowRecoveryConfigSchema` with defaults and validation |

---

## Tool Execution Targets: Sandbox, Host, and Computer Use

The model picks between sandbox tools (`file_*`, `bash`), host tools (`host_file_*`, `host_bash`), browser tools, and computer use within one agent loop.

Computer-use tools are proxy tools provided by the bundled `computer-use` skill. `src/daemon/host-proxy-preactivation.ts` activates the skill for conversations whose client, or another connected client of the same person, can carry out the actions. Each tool forwards its action through `HostCuProxy` (`src/daemon/host-cu-proxy.ts`), which handles request/resolve proxying, step counting, loop detection, and observation formatting. Skill projection drops actions the client's operating system does not support (`supported_client_os` in `TOOLS.json`). On platform-hosted assistants an action can target the assistant's own desktop instead of a connected computer (`src/tools/computer-use/target.ts`). These tools are not core-registered at daemon startup; they exist only through skill projection.

### Sandbox Filesystem and Host Access

```mermaid
graph TB
    CALL["Model tool call"] --> EXEC["ToolExecutor"]
    EXEC --> CHECK["Permission check<br/>gateway risk classification<br/>+ auto-approve threshold"]
    CHECK -->|"deny"| BLOCK["Blocked"]
    CHECK -->|"prompt"| PROMPT["confirmation_request<br/>executionTarget: sandbox or host"]
    PROMPT -->|"declined"| BLOCK
    PROMPT -->|"approved"| RUN["Run the tool"]
    CHECK -->|"allow"| RUN

    RUN -->|"file_read / file_write / file_edit"| SB_FILE_TOOLS["Sandbox file tools<br/>path-scoped to sandbox root"]
    SB_FILE_TOOLS --> SB_FS["Workspace filesystem root<br/>$VELLUM_WORKSPACE_DIR"]

    RUN -->|"bash"| WRAP["buildShellInvocation()<br/>(packages/environments/shell)"]
    WRAP --> GUARD["guardShellInvocation()<br/>(macOS: sandbox-exec)"]
    GUARD --> SHELL["bash -c in $VELLUM_WORKSPACE_DIR<br/>sanitized env (safe-env allowlist)"]
    SHELL --> SB_FS
    SHELL -.->|containerized deployments| CONTAINER["Container boundary<br/>(Docker / remote host) provides<br/>OS-level isolation"]

    RUN -->|"host_file_* / host_bash"| HOST_EXEC["Host filesystem / shell"]
    RUN -->|"computer_use_*"| CU["HostCuProxy<br/>→ desktop client"]
```

- **Workspace scoping (software-enforced)**: `file_read`, `file_write`, and `file_edit` path-check every access against `$VELLUM_WORKSPACE_DIR`, including symlink resolution. `bash` spawns `bash -c` in the workspace directory with a sanitized environment. On macOS it runs under `sandbox-exec` (`tools/terminal/shell-guard.ts`), so a command can only signal processes it started and can read but not change `data/db`, the workspace's `.git`, the protected directory, the installed runtimes and local backups; nothing else is OS-confined on local installs. A tool that brings its own macOS sandbox fails inside it. Commands are gated by risk classification and the conversation's auto-approve threshold, with workspace path checks applied to allowlisted commands on non-containerized installs. Containerized deployments (`vellum hatch --remote docker`, remote hosts) get OS-level isolation from the container boundary. Workflow scripts run in a separate QuickJS-WASM sandbox with no ambient capabilities.
- **Host tools unchanged**: `host_bash`, `host_file_read`, `host_file_write`, and `host_file_edit` always execute directly on the host regardless of deployment mode.
- Sandbox defaults: `file_*` and `bash` execute within `$VELLUM_WORKSPACE_DIR`.
- Host access is explicit: `host_file_read`, `host_file_write`, `host_file_edit`, and `host_bash` are separate tools.
- Confirmation payloads include `executionTarget` (`sandbox` or `host`) so clients can label where the action will run.

---

## Slash Command Resolution

A user message passes through `resolveSlash()` (`src/daemon/conversation-slash.ts`) before the agent loop, whether it is handled at once or drained from the queue. Resolution matches a fixed set of built-in commands.

```mermaid
graph TB
    INPUT["User input"]
    RESOLVE{"resolveSlash()"}
    PASSTHROUGH["Agent loop"]
    HANDLED["Fixed reply<br/>no model call"]
    CONTEXT["Compact or clean<br/>the conversation context"]

    INPUT --> RESOLVE
    RESOLVE -->|"passthrough"| PASSTHROUGH
    RESOLVE -->|"unknown<br/>(/model, /models, /context,<br/>/status, /commands)"| HANDLED
    RESOLVE -->|"compact / clean"| CONTEXT
```

- **Informational commands** return a fixed reply. Both the command and the reply are saved in the conversation. `/model <profile>` also switches the active inference profile (`llm.activeProfile`).
- **`/compact` and `/clean`** act on the conversation's context.
- **Everything else** passes through to the agent loop, including slash-like tokens that are not recognized.
- **Queue:** the drain uses `classifySlash()`, which has no side effects, to decide which waiting messages can share a turn.

---

## Dynamic Skill Authoring — Tool Flow

The assistant can write, test, and save new skills at runtime. Saved skills live in `$VELLUM_WORKSPACE_DIR/skills/` (managed skills directory).

```mermaid
graph LR
    TEST["Try the approach<br/>with bash"] --> SCAFFOLD["scaffold_managed_skill"]
    SCAFFOLD --> STORE["createManagedSkill()<br/>(managed-store.ts)"]
    STORE --> SKILL_DIR["skills/&lt;id&gt;/<br/>SKILL.md + companion files"]
    SKILL_DIR --> LOAD["skill_load"]
    SKILL_DIR --> RESEED["SKILL.md mtime check<br/>reseeds capability cards"]
    DELETE["delete_managed_skill"] --> SKILL_DIR
```

- `scaffold_managed_skill`, `delete_managed_skill`, and `find_similar_skills` come from the bundled `skill-management` skill. Creating and deleting are classified **High** risk, so they prompt unless the user's auto-approve threshold covers high risk or a trust rule lowers it.
- Managed-store writes are atomic, which prevents partial `SKILL.md` files.
- After a skill is saved or deleted, capability cards reseed from the `SKILL.md` set (`src/skills/workspace-skill-md-signature.ts`). The next turn continues in the same conversation.
- `skill_load` resolves the recursive include graph (via `include-graph.ts`) before emitting output. Missing children are listed as suggested skills without child `<loaded_skill>` markers; cycles still produce `isError: true` with no marker. Valid includes produce an "Included Skills (immediate)" metadata section.

### Skills Authoring via HTTP

Clients can author managed skills without going through the agent loop (`src/runtime/routes/skills-routes.ts`):

1. **Draft** (`POST /v1/skills/draft`): takes source text with optional YAML frontmatter, fills missing metadata with an LLM call, and falls back to deterministic heuristics if the provider is unavailable.
2. **Create** (`POST /v1/skills`): takes the finished metadata and body, calls `createManagedSkill()`, enables the skill in config, and broadcasts `skills_state_changed`.

### Include Graph Validation

Skills can declare child relationships via the `includes` frontmatter field (a JSON array of skill IDs). When `skill_load` loads a parent skill, it attempts to resolve and auto-install missing includes before emitting output. Available includes are appended to the loaded skill output; unavailable includes are surfaced as suggestions instead of blocking the parent skill.

```mermaid
graph LR
    LOAD["skill_load(parent)"] --> CATALOG["loadSkillCatalog()"]
    CATALOG --> INDEX["indexCatalogById()"]
    INDEX --> AUTOINSTALL["Attempt catalog auto-install<br/>for missing includes"]
    AUTOINSTALL --> RESOLVE["collectAllMissing(rootId, index)<br/>+ validateIncludeCycles(rootId, index)"]
    RESOLVE -->|"ok + no missing child"| OUTPUT["Emit output +<br/>Included Skills (immediate)<br/>+ loaded_skill markers"]
    RESOLVE -->|"ok + missing child"| OUTPUT_MISSING["Emit parent output +<br/>Suggested Included Skills<br/>without child markers"]
    RESOLVE -->|"cycle detected"| ERR_CYCLE["isError: true<br/>no loaded_skill marker"]
```

**Validation rules:**

- **Missing children**: Missing includes trigger catalog auto-install attempts. Any include still unavailable is listed under "Suggested Included Skills (not loaded)" and does not receive a `<loaded_skill>` marker.
- **Cycles**: Three-state DFS (unseen → visiting → done) detects direct and indirect cycles. The error includes the cycle path.
- **Fail-closed cycles**: Circular include chains still return `isError: true` with no `<loaded_skill>` marker.

**Key constraint**: Include metadata is advisory. Available included skills are appended to the parent output and receive explicit `<loaded_skill>` markers; unavailable included skills remain suggestions so the agent can search for and install them if the task needs their guidance or tools.

| Source File                             | Purpose                                                                                                               |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `assistant/src/skills/include-graph.ts` | `indexCatalogById()`, `getImmediateChildren()`, `validateIncludes()`, `validateIncludeCycles()`, `traverseIncludes()` |
| `assistant/src/tools/skills/load.ts`    | Include resolution integration in `skill_load` execute path                                                           |
| `assistant/src/config/skills.ts`        | `includes` field parsing from SKILL.md frontmatter                                                                    |
| `assistant/src/skills/managed-store.ts` | `includes` emission in `buildSkillMarkdown()`                                                                         |

---

## Dynamic Skill Tool System — Runtime Tool Projection

Skills can expose custom tools via a `TOOLS.json` manifest alongside their `SKILL.md`. When a skill is activated during a conversation, its tools are loaded, registered, and made available to the agent loop. `skill_load` shows the model the tools and their schemas, and the model calls them through `skill_execute`, which resolves the inner tool before the permission gates run.

### Bundled Skill Retrieval Contract (CLI-First)

Config/status retrieval instructions in bundled `SKILL.md` files are CLI-first. Retrieval should flow through canonical `vellum` CLI surfaces (`assistant config get` for generic settings, secure credential surfaces for secrets, and domain reads where available) instead of direct gateway curl snippets or credential store lookups.

```mermaid
graph LR
    SKILL["SKILL.md retrieval instruction"] --> BASH["bash tool"]
    BASH --> CLI["assistant config get / secure credential surfaces / domain reads"]
    CLI --> GW["Gateway read route (when needed)"]
    GW --> RT["Runtime handler/config service"]
```

Rules, with the retrieval patterns enforced by `src/__tests__/bundled-skill-retrieval-guard.test.ts`:

- Retrieval reads use `bash` + canonical CLI surfaces (`assistant config get` and domain read commands where available).
- Direct gateway `curl` + manual bearer headers are for control-plane writes/actions, not retrieval reads.
- Bundled skill docs must not instruct direct credential store lookups (`security find-generic-password`, `secret-tool`) for retrieval.
- `host_bash` is not used for Vellum CLI retrieval commands unless intentionally allowlisted.
- Credentialed API calls from `bash` go through the egress proxy (`network_mode: "proxied"` with `credential_ids`), which adds the credential to the outbound request outside the command's process. The isolation covers injection, not output: a response that echoes the credential reaches the assistant. `host_bash` has no such protection.

### Skill Directory Structure

Each skill directory (bundled, managed, workspace, or extra) may contain:

```
skills/<skill-id>/
  SKILL.md          # Skill instructions (frontmatter + markdown body; optional includes: [...] for child skills)
  TOOLS.json        # Tool manifest (optional — skills without tools are instruction-only)
  tools/            # Executor scripts referenced by TOOLS.json
    my-tool.ts      # Exports run(input, context) → ToolExecutionResult
```

### Where Skills Come From

- **Bundled skills** ship with the assistant in `assistant/src/config/bundled-skills/`: computer use, app building, messaging, schedules, phone calls, subagents, and similar.
- **Catalog skills** live in the repository's `skills/` directory and are installed into the workspace on demand: Gmail, Google Calendar, weather, channel setup guides, and similar.
- **Managed, workspace, extra, and plugin skills** come from the user, from configured directories, and from installed plugins.

Browser automation is not a skill. It is provided by the core browser tools and the `assistant browser` CLI (`assistant/src/tools/browser/`, `assistant/src/browser/`).

### Activation and Projection Flow

```mermaid
graph TB
    subgraph "Activation Sources"
        MARKER["&lt;loaded_skill id=&quot;...&quot; /&gt;<br/>marker in conversation history"]
        CONFIG["Config / session<br/>preactivatedSkillIds"]
    end

    subgraph "Per-Turn Projection (conversation-skill-tools.ts)"
        DERIVE["deriveActiveSkills(history)<br/>scan all messages for markers"]
        UNION["Union: context-derived ∪ preactivated"]
        DIFF["Diff vs previous turn"]
        UNREGISTER["unregisterSkillTools(removedId)<br/>tear down stale tools"]
        CATALOG["loadSkillCatalog()<br/>bundled + managed + workspace<br/>+ extra + plugin"]
        LOAD_MANIFEST["loadManifestForSkill()<br/>read TOOLS.json from skill dir"]
        FACTORY["createSkillToolsFromManifest()<br/>→ Tool[]"]
        REGISTER["registerSkillTools(tools)<br/>add to global tool registry"]
        PROJECTION["SkillToolProjection<br/>allowedToolNames"]
    end

    subgraph "Tool Call"
        EXECUTE["skill_execute<br/>may call the allowed tools"]
    end

    MARKER --> DERIVE
    CONFIG --> UNION
    DERIVE --> UNION
    UNION --> DIFF
    DIFF -->|"removed IDs"| UNREGISTER
    UNION --> CATALOG
    CATALOG --> LOAD_MANIFEST
    LOAD_MANIFEST --> FACTORY
    FACTORY --> REGISTER
    REGISTER --> PROJECTION
    PROJECTION --> EXECUTE
```

**Internal preactivation**: Some bundled skills are preactivated programmatically rather than by model discovery. For example, `src/daemon/host-proxy-preactivation.ts` adds `computer-use` to `preactivatedSkillIds` when a client can carry out its actions, and `projectSkillTools()` then registers the skill's tools on the first turn.

### Skill Tool Execution

Skill tool executors are TypeScript scripts that export a `run(input, context)` function. `runSkillToolScript()` (`src/tools/skills/skill-script-runner.ts`) routes on the `execution_target` field in `TOOLS.json`:

```mermaid
graph TB
    CALL["skill_execute"] --> EXEC["ToolExecutor<br/>resolves the inner tool"]
    EXEC --> RUNNER["runSkillToolScript()"]
    RUNNER --> TARGET{"execution_target?"}
    TARGET -->|"sandbox"| SANDBOX["Separate subprocess<br/>sanitized environment"]
    TARGET -->|"host"| BUNDLED{"First-party<br/>bundled skill?"}
    BUNDLED -->|"Yes"| HOST["Dynamic import + run()<br/>in the daemon process"]
    BUNDLED -->|"No"| REFUSED["Refused"]
```

Only first-party bundled skills may run in the daemon process. A script path that leaves the skill directory is refused, and so is a tool whose skill changed after it was loaded.

### Permission Flow for Skill Tools

Skill tools go through the same gates as every other tool, with one difference in `DefaultApprovalPolicy` (`src/permissions/approval-policy.ts`): tools from third-party (non-bundled) skills and plugins are allowed only when their risk is within the user's auto-approve threshold, and prompt otherwise, even when they are workspace-scoped. Their code is unreviewed, so the sensitive-tool gate also escalates them to the guardian when someone else triggers them. See [Permission and Trust Security Model](docs/architecture/security.md#permission-and-trust-security-model).

### Inline Skill Command Expansion

Skills can embed dynamic shell output in their SKILL.md body using ``!`command` `` tokens. When `skill_load` processes a skill containing these tokens, it runs the commands and substitutes their output inline, so a skill can include project-specific context (e.g., directory listings, config values) without manual edits.

#### Syntax and Parsing

`parseInlineCommandExpansions()` parses ``!`command` `` tokens from the SKILL.md body after frontmatter extraction. The parser:

- Extracts all tokens outside fenced code blocks (documentation examples in fenced blocks are ignored)
- Assigns each token a stable `placeholderId` in the order it appears
- Rejects malformed tokens: empty commands, nested backticks, and unmatched opening backticks produce `InlineCommandExpansionError` entries and are not run

#### Transitive Version Hash

When a skill contains inline command expansions, the permission system computes a **transitive version hash** (`tv1:<sha256>`) that covers the root skill and all its included children (DFS pre-order). The hash folds:

1. Each visited skill ID (graph structure)
2. Each visited skill's directory content hash (file changes)

Editing any file in the root skill or any included child changes the hash, so a trust rule pinned to the old version stops matching. The hash is computed by `computeTransitiveSkillVersionHash()`. Missing children or cycles in the include graph raise `TransitiveHashError`; the permission request then carries no hash and no version-pinned rule can match.

#### Permission Gating (`skill_load_dynamic:*`)

Inline-command skill loads are classified **High** risk by the gateway skill risk classifier (`gateway/src/risk/skill-risk-classifier.ts`). The auto-approve threshold then governs them like any other high-risk action: they run without a prompt only at **Full access** (`autoApproveUpTo: "high"`) and prompt at every level below it.

These guarantees sit alongside the threshold:

- **Trust rules (guardian).** A user trust rule that covers the load re-classifies its risk inside the gateway (arriving as matchType `user_rule`), so a guardian's own load can run without prompting. A trust rule does not lift the sensitive-tool capability floor, so a non-guardian actor's covered load is still escalated to the guardian. Rules use a separate namespace, most specific first:
  1.  `skill_load_dynamic:<skill-id>@<transitive-hash>`: this exact version
  2.  `skill_load_dynamic:<skill-id>`: any version
- **Guardian-only self-approval (sensitive-tool gate).** A contact's load is escalated to the guardian, and an unknown sender's is denied, by the capability floor in `tools/tool-approval-handler.ts` (`sensitiveToolReach` → `resolveSensitiveToolDecision`), which no threshold, including Full access, can lift. The guardian self-approves (`proceed`) and the threshold then governs.
- **Non-interactive denial.** An uncovered load in a session with no interactive client is denied outright, regardless of threshold, because embedded shell must never run unattended without a covering rule. Enforced in `tools/permission-checker.ts` via `isDynamicSkillLoadInvocation`.

```mermaid
graph TB
    LOAD["skill_load(selector)"] --> CHECK{"Has inline<br/>command tokens?"}
    CHECK -->|"No"| NORMAL["Low risk"]
    CHECK -->|"Yes"| SENS{"Guardian?"}
    SENS -->|"No"| ESCALATE["Contact: escalate to guardian<br/>Unknown sender: denied"]
    SENS -->|"Yes"| RULE{"Covering trust rule<br/>or interactive client?"}
    RULE -->|"Neither"| DENY["Denied"]
    RULE -->|"Either"| THRESH{"Risk within<br/>autoApproveUpTo?"}
    THRESH -->|"No"| PROMPT["Prompt guardian"]
    THRESH -->|"Yes"| SOURCE{"Eligible source?"}
    PROMPT -->|"approved"| SOURCE
    SOURCE -->|"No (extra, plugin)"| FAIL_SOURCE["Error returned"]
    SOURCE -->|"Yes"| RENDER["Execute + render"]
```

#### Command Execution

`runInlineCommand()` (`src/skills/inline-command-runner.ts`) runs each command in a subprocess in the conversation's working directory:

- **Sanitized environment**: Uses `buildSanitizedEnv()` and also removes the gateway URL and workspace paths, so no API keys, tokens, or credentials are in the environment
- **No credential proxy**: No CES client, no credential materialization
- **Isolation**: Approving such a skill means trusting its commands. Containerized deployments also isolate their network and filesystem access at the container boundary.
- **Limits**: Wall-clock time (`DEFAULT_TIMEOUT_MS`) and output size (`MAX_OUTPUT_CHARS`)
- **Binary rejection**: Output with too many non-printable characters (`BINARY_THRESHOLD`) is rejected
- **Stdout only**: stderr is discarded; ANSI escape sequences are stripped from stdout

The runner returns a deterministic `InlineCommandResult` with machine-readable failure reasons (`timeout`, `non_zero_exit`, `binary_output`, `spawn_failure`); raw stderr is never surfaced.

#### Rendering Flow

`renderInlineCommands()` processes expansions one at a time and replaces each token with an XML-wrapped result:

- **Success**: `<inline_skill_command index="N">...output...</inline_skill_command>`, with the output XML-escaped
- **Failure**: `<inline_skill_command index="N">[inline command unavailable: <reason>]</inline_skill_command>`

Rendering applies at two levels during `skill_load`:

1. **Root skill**: Expansions are rendered before the skill body is emitted.
2. **Included children**: Each included child skill's body is rendered independently. If rendering a child throws, its raw tokens are replaced with a safe stub and the other children still render.

Read-only skill loads never run commands; the tokens become stubs.

#### Source Restriction

Only skills from **bundled**, **managed**, and **workspace** sources are eligible for inline command expansion (`INLINE_COMMAND_ELIGIBLE_SOURCES` in `load.ts`). Skills from **extra** directories and **plugins** are rejected with an error message, for the root skill and for included children. Unknown source types also fail closed.

#### Fail-Closed Behavior Summary

| Layer            | Failure mode                                         | Behavior                                                     |
| ---------------- | ---------------------------------------------------- | ------------------------------------------------------------ |
| Parser           | Malformed token (empty, nested backtick, unmatched)  | Logged as error, not run                                     |
| Source check     | `extra`, `plugin`, or unknown source                 | `skill_load` returns error, no `<loaded_skill>` marker       |
| Permission       | No trust rule and non-interactive                    | Denied                                                       |
| Runner           | Timeout, non-zero exit, binary output, spawn failure | Deterministic stub rendered, no raw stderr                   |
| Renderer (child) | Exception during render                              | Raw tokens replaced with a stub, sibling rendering continues |

#### Key Source Files

| File                                                | Role                                                                                             |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `assistant/src/skills/inline-command-expansions.ts` | `parseInlineCommandExpansions()`: token parser                                                   |
| `assistant/src/skills/inline-command-runner.ts`     | `runInlineCommand()`: command executor                                                           |
| `assistant/src/skills/inline-command-render.ts`     | `renderInlineCommands()` — token replacement and XML wrapping                                    |
| `assistant/src/skills/transitive-version-hash.ts`   | `computeTransitiveSkillVersionHash()` — hash covering root + included children                   |
| `assistant/src/tools/skills/load.ts`                | `skill_load` execute path: source check, render integration                                      |
| `assistant/src/permissions/checker.ts`              | Skill metadata and transitive hash sent with risk classification, `isDynamicSkillLoadInvocation` |
| `gateway/src/risk/skill-risk-classifier.ts`         | High-risk classification, `skill_load_dynamic:*` rule matching and allowlist options             |
| `assistant/src/tools/permission-checker.ts`         | Non-interactive denial of uncovered dynamic loads (`isDynamicSkillLoadInvocation`)               |

### Key Source Files

| File                                                | Role                                                                                         |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `assistant/src/config/skills.ts`                    | Skill catalog loading: bundled, managed, workspace, extra directories                        |
| `assistant/src/config/bundled-skills/`              | Bundled skill directories                                                                    |
| `assistant/src/skills/tool-manifest.ts`             | `TOOLS.json` parser and validator                                                            |
| `assistant/src/skills/active-skill-tools.ts`        | `deriveActiveSkills()` — scans history for `<loaded_skill>` markers                          |
| `assistant/src/skills/include-graph.ts`             | Include graph builder: `indexCatalogById()`, `validateIncludes()`, `validateIncludeCycles()` |
| `assistant/src/daemon/conversation-skill-tools.ts`  | `projectSkillTools()` — per-turn projection, register/unregister lifecycle                   |
| `assistant/src/tools/skills/skill-tool-factory.ts`  | `createSkillToolsFromManifest()` — manifest entries to Tool objects                          |
| `assistant/src/tools/skills/skill-script-runner.ts` | Routes by execution target; in-process runner for bundled skills                             |
| `assistant/src/tools/skills/sandbox-runner.ts`      | Sandbox runner: isolated subprocess execution                                                |
| `assistant/src/tools/registry.ts`                   | `registerSkillTools()` / `unregisterSkillTools()` — global tool registry                     |
| `assistant/src/tools/skills/execute.ts`             | `skill_execute` dispatch to the inner tool                                                   |
| `assistant/src/permissions/approval-policy.ts`      | Approval rules for skill and plugin tools                                                    |

---

## Permission and Trust Security Model

Every tool call is classified and checked before it runs. The gateway and the assistant share the work:

- The **gateway** classifies risk (`classify_risk` over IPC, `gateway/src/risk/`), stores the trust rules and auto-approve thresholds, and decides each actor's `TrustClass`.
- The **assistant** applies the sensitive-tool capability floor, decides allow, prompt, or deny, shows the prompt, runs the tool, and writes the `tool_invocations` audit row.

```mermaid
graph LR
    CALL["Tool invocation"] --> CLASSIFY["Gateway:<br/>classify risk,<br/>apply trust rules"]
    CLASSIFY --> GATES["Pre-execution gates<br/>+ capability floor"]
    GATES -->|"passed"| POLICY["Risk vs.<br/>auto-approve threshold"]
    GATES -->|"non-guardian,<br/>sensitive tool"| GUARDIAN["Scoped grant<br/>or guardian approval"]
    GATES -->|"blocked"| DENY["Denied"]
    POLICY -->|"within"| RUN["Execute"]
    POLICY -->|"above, interactive"| PROMPT["confirmation_request"]
    POLICY -->|"above, no human to ask"| BACKGROUND["Allowed only within the guardian's<br/>background threshold, else denied"]
```

- **It fails closed.** The assistant has no local classifier. When the gateway is unreachable, classification fails and the threshold resolves to `"none"`.
- **Trust rules change the risk level only.** A rule raises or lowers what a matching call is classified as; it is not an allow or deny list. Rules are managed through the gateway's `/v1/trust-rules` routes.
- **Paths are resolved first.** File paths and the working directory are symlink-resolved before classification, and a sandboxed shell command loses its automatic approval if a path argument resolves outside the workspace.
- **Saving "always allow"** means the client creates a trust rule in the gateway. `POST /v1/confirm` accepts only allow or deny for the call at hand.

The full model, with the evaluation order, thresholds, classifiers, capability floor, and prompt contents, is in [Security Architecture](docs/architecture/security.md#permission-and-trust-security-model).

| File                                           | Role                                                                      |
| ---------------------------------------------- | ------------------------------------------------------------------------- |
| `assistant/src/tools/executor.ts`              | `ToolExecutor`: classification, gates, permission check, execution, audit |
| `assistant/src/tools/tool-approval-handler.ts` | Pre-execution gates and the capability floor                              |
| `assistant/src/tools/permission-checker.ts`    | Policy adjustments, non-interactive routing, prompting                    |
| `assistant/src/permissions/checker.ts`         | `classifyRisk()` and `check()`                                            |
| `assistant/src/permissions/approval-policy.ts` | `DefaultApprovalPolicy`                                                   |
| `assistant/src/permissions/prompter.ts`        | `confirmation_request` → `confirmation_response`                          |
| `gateway/src/risk/`                            | Risk classifiers and the trust rule cache                                 |
| `gateway/src/db/trust-rule-store.ts`           | Trust rule storage                                                        |

---

## Opportunistic Message Queue — Handoff Flow

A message sent while the assistant is working waits, and the running turn or wake hands over to it at its next step. The assistant then answers with what was already done still in its history.

```mermaid
sequenceDiagram
    participant Client
    participant Queue as Message queue
    participant Loop as Running turn or wake

    Client->>Queue: Message while busy
    Queue-->>Client: message_queued
    Loop->>Loop: Finishes the current tool step
    Loop->>Queue: canHandoffAtCheckpoint()?
    Queue-->>Loop: A message is waiting
    Loop-->>Client: generation_handoff
    Queue-->>Client: message_dequeued
    Note over Queue,Loop: The next turn answers the waiting message
    Loop-->>Client: Streamed reply, message_complete
```

### Waiting

- **App messages** wait in the conversation's `MessageQueue` (`src/daemon/conversation-queue-manager.ts`), first in, first out. The queue is bounded by the estimated size of its contents (`DEFAULT_MAX_QUEUE_BYTES`), not by a number of messages. A message that would exceed the budget is rejected unless the queue is empty.
- **Channel messages** (iMessage, Telegram, Slack, and so on) wait outside that queue, because their reply is delivered through the channel. `withChannelTurnAdmission` (`src/runtime/routes/inbound-stages/channel-turn-admission.ts`) runs them one at a time in arrival order, and `src/daemon/waiting-channel-turns.ts` tells the running turn that they are waiting.

### Handing Over

`Conversation.canHandoffAtCheckpoint()` is checked after each completed tool step, by foreground turns (`src/daemon/conversation-agent-loop.ts`) and by background wakes (`src/runtime/agent-wake.ts`). When it says yes, the loop stops there and the waiting message gets the next turn.

- A channel message can cut a turn short only when it comes from the guardian or from the person the turn is running for, when nobody else's message is ahead of it, and when a person wrote it (a reaction does not count). Otherwise it waits for the turn to end, because the next turn runs as its sender and could not resume the work.
- A wake whose hint is not saved in the conversation finishes first, so its work is not lost.
- A silent wake such as a heartbeat hands over too, and sends nothing.

### Draining

`drainQueue` (`src/daemon/conversation-process.ts`) runs when a turn ends or hands over. Consecutive ordinary messages from the same sender and the same client context are answered together in one turn. Slash commands, verification setup, and app surface actions each run alone.

If a drained message cannot start its turn because another turn took over, it goes back to the front of the queue (`message_requeued`), so an accepted message is not lost. Deleting a waiting message emits `message_queued_deleted`. Stopping the running turn does not clear the queue.

With the `interrupt-on-send` feature flag, an app message from the person the turn is running for stops the running turn and takes its place instead of queueing, unless the turn cannot be stopped in time (`src/daemon/conversation-interrupt.ts`).

---

## Assistant Events — SSE Transport Layer

The assistant-events system provides a single, shared publish path that fans out to all connected clients via HTTP SSE. Each message is wrapped in an event envelope and serialised as JSON.

### Data Flow

```mermaid
graph LR
    SOURCES["Agent loop, routes, services"] -->|"broadcastMessage()"| HUB["assistantEventHub<br/>(assistant-event-hub.ts)<br/>ordered fan-out,<br/>targeting"]
    HUB --> SSE_ROUTE["GET /v1/events<br/>(events-routes.ts)<br/>bounded buffer, heartbeat,<br/>replay"]
    SSE_ROUTE --> CLIENTS["Web, desktop, and mobile clients"]
    SSE_ROUTE --> HOST["Clients that run host tools"]
```

`broadcastMessage()` works out from the message type which capability a client needs. Host tool requests go only to clients that declare it; other messages go to every subscriber whose conversation filter matches.

### Event Envelope

| Field            | Type                | Description                                                     |
| ---------------- | ------------------- | --------------------------------------------------------------- |
| `id`             | `string` (UUID)     | Globally unique event identifier                                |
| `conversationId` | `string?`           | Resolved conversation ID when available                         |
| `seq`            | `number?`           | Per-conversation sequence number, absent on unscoped broadcasts |
| `emittedAt`      | `string` (ISO-8601) | Server-side timestamp                                           |
| `message`        | `AssistantEvent`    | The outbound message payload                                    |

### SSE Frame Format

```
event: assistant_event\n
id: <uuid>\n
data: <JSON-serialised event>\n
\n
```

Keep-alive heartbeats, every `DEFAULT_HEARTBEAT_INTERVAL_MS` by default:

```
: heartbeat\n
\n
```

### Subscription Lifecycle

`GET /v1/events` takes an optional `conversationId` or `conversationKey` to limit the stream to one conversation.

| Event                                             | Action                                                                   |
| ------------------------------------------------- | ------------------------------------------------------------------------ |
| Client reconnects with `lastSeenSeq`              | Missed events are replayed from the ring buffer when it still holds them |
| Client disconnects or cancels the reader          | The subscription is disposed and the stream closes                       |
| New connection exceeds the hub's `maxSubscribers` | The oldest subscriber is evicted and its stream closes                   |
| Client reads too slowly and its buffer fills      | The subscriber is dropped; the client reconnects                         |

### Key Source Files

| File                                                 | Role                                                                        |
| ---------------------------------------------------- | --------------------------------------------------------------------------- |
| `assistant/src/runtime/assistant-event.ts`           | Event envelope, `buildAssistantEvent()` factory, SSE framing helpers        |
| `assistant/src/runtime/assistant-event-hub.ts`       | `AssistantEventHub`, its process-level singleton, and `broadcastMessage()`  |
| `assistant/src/runtime/assistant-event-targeting.ts` | `matchesTargeting()`, the targeting check live fanout and replay share      |
| `assistant/src/runtime/assistant-stream-state.ts`    | Sequence counters and ring buffer behind reconnect and `events/tail` replay |
| `assistant/src/runtime/routes/events-routes.ts`      | `handleSubscribeAssistantEvents()`, the SSE route handler                   |

---

## Notification System — Signal-Driven Decision Engine

The notification module (`assistant/src/notifications/`) uses a signal-based architecture where producers emit free-form events and an LLM-backed decision engine determines whether, where, and how to notify the user. See `assistant/src/notifications/README.md` for the full developer guide.

```
Producer → NotificationSignal → Candidate Generation → Decision Engine (LLM) → Deterministic Checks → Broadcaster → Conversation Pairing → Adapters → Delivery
                                                              ↑                                                            ↓
                                                      Preference Summary                                    notification_conversation_created SSE event
                                                      Conversation Candidates                                (creation-only — not emitted on reuse)
```

### Channel Policy Registry

`assistant/src/channels/config.ts` is the **single source of truth** for per-channel notification behavior. Every `ChannelId` must have an entry in the `CHANNEL_POLICIES` map (enforced at compile time via `satisfies Record<ChannelId, ChannelNotificationPolicy>`). Each policy defines:

- **`deliveryEnabled`** — whether the channel can receive notification deliveries. The `NotificationChannel` type is derived from this flag: only channels with `deliveryEnabled: true` are valid notification targets.
- **`conversationStrategy`** — how the notification pipeline materializes conversations for the channel:
  - `start_new_conversation` — creates a fresh conversation per delivery (e.g. vellum desktop/mobile conversations)
  - `continue_existing_conversation` — intended to append to an existing channel-scoped conversation; currently materializes a background audit conversation per delivery (e.g. Telegram)
  - `push_only`: a mobile push with no conversation of its own (the platform channel)
  - `not_deliverable` — channel cannot receive notifications (e.g. phone)

Helper functions: `getDeliverableChannels()`, `getChannelPolicy()`, `isNotificationDeliverable()`, `getConversationStrategy()`.

### Conversation Pairing and Conversation Routing

Every notification delivery materializes a conversation + seed message **before** the adapter sends it (`conversation-pairing.ts`). The pairing function accepts a `conversationAction` from the decision engine:

- **`reuse_existing`**: Looks up the target conversation. If valid (it exists and has the same `source` as the signal, `'notification'` by default), the seed message is appended to the existing conversation. If invalid, falls back to creating a new conversation with `conversationFallbackUsed: true`.
- **`start_new` (default)**: Creates a fresh conversation per delivery.

This ensures:

1. Every delivery has an auditable conversation trail in the conversations table
2. Clients can deep-link directly into the notification conversation
3. Delivery audit rows in `notification_deliveries` carry `conversation_id`, `message_id`, `conversation_strategy`, `conversation_action`, `conversation_target_id`, and `conversation_fallback_used` columns

The pairing function (`pairDeliveryWithConversation`) is resilient — errors are caught and logged without breaking the delivery pipeline.

### Notification Conversation Materialization

The notification pipeline uses a single conversation materialization path across producers:

1. **Canonical pipeline** (`emitNotificationSignal` → decision engine → broadcaster → conversation pairing → adapters): The broadcaster pairs each delivery with a conversation, then dispatches a `notification_intent` SSE event via the Vellum adapter. The payload includes `deepLinkMetadata` (e.g. `{ conversationId, messageId }`) so the client can deep-link to the relevant context when the user taps the notification. When `messageId` is present, the client scrolls to that specific message within the conversation (message-level anchoring).
2. **Guardian bookkeeping** (`dispatchGuardianQuestion`): Guardian dispatch creates the gateway `guardian_requests` row and records `guardian_request_deliveries` derived from pipeline delivery results and the per-dispatch `onConversationCreated` callback — there is no separate conversation-creation path.

### Conversation Surfacing via `notification_conversation_created` (Creation-Only)

The `notification_conversation_created` SSE event is emitted **only when a brand-new conversation is created** by the broadcaster. Reusing an existing conversation does not trigger this event, because clients already know about the conversation from the original creation. This is enforced in `broadcaster.ts` by gating on `pairing.createdNewConversation === true`.

When a new vellum notification conversation is created (strategy `start_new_conversation`), the broadcaster emits the event **immediately** (before waiting for slower channel deliveries like Telegram). This pushes the conversation to clients so they can show it in the sidebar and deep-link to it.

### Conversation-Created Events

An SSE push event surfaces new conversations in the client sidebar:

- **`notification_conversation_created`** — Emitted by `broadcaster.ts` when a notification delivery **creates** a new vellum conversation (strategy `start_new_conversation`, `createdNewConversation: true`). **Not** emitted when a conversation is reused. Payload: `{ conversationId, title, sourceEventName }`.

The daemon persists the conversation and its initial message before broadcasting, so a client that receives the event can fetch the conversation immediately. A guardian-sensitive conversation is announced only to the guardian's own connections.

### Conversation Routing Decision Flow

The decision engine produces per-channel conversation actions using a candidate-driven approach:

1. **Candidate generation** (`conversation-candidates.ts`): Queries recent notification-sourced conversations (bounded by `CANDIDATE_RECENCY_WINDOW_MS` and `MAX_CANDIDATES_PER_CHANNEL`) and enriches them with guardian context (pending request counts).
2. **LLM decision**: The candidate set is serialized into the system prompt. The LLM chooses `start_new` or `reuse_existing` (with a candidate `conversationId`) per channel.
3. **Strict validation** (`validateConversationActions`): Reuse targets must exist in the candidate set. Invalid targets are downgraded to `start_new`.
4. **Pairing execution**: `pairDeliveryWithConversation` executes the conversation action — appending to an existing conversation on reuse, creating a new one otherwise.
5. **Creation-only gating**: `notification_conversation_created` fires only on actual creation, not on reuse.
6. **Audit trail**: Conversation actions are persisted in both `notification_decisions.validation_results` and `notification_deliveries` columns (`conversation_action`, `conversation_target_id`, `conversation_fallback_used`).

### Guardian Request Conversation Affinity

Guardian questions and access requests stay in the conversation they belong to. Two post-decision guards in `decision-engine.ts` override the LLM's conversation choice for the vellum channel:

- **Hint present:** `enforceConversationAffinity` routes to the conversation named in the signal's `conversationAffinityHint`. For a phone call, `dispatchGuardianQuestion` sets the hint to the conversation the call's first question opened, so all questions from one call land together.
- **No hint:** `enforceGuardianRequestConversationAffinity` forces `start_new`, so unrelated requests do not pile up in whichever guardian conversation is most recent.

### Guardian Multi-Request Disambiguation in Reused Conversations

When several guardian questions share one conversation, the guardian tells them apart with **request codes**:

- **Single pending request**: Matched automatically.
- **Multiple pending requests**: The guardian prefixes the reply with the request code (e.g. `A1B2C3 yes, allow it`).
- **No match**: A disambiguation message lists the active request codes.

`src/runtime/guardian-reply-router.ts` applies this for app conversations and for channel messages alike.

### Schedule Routing Metadata

Schedules, including one-time reminders, carry a `routingIntent` (`single_channel` | `multi_channel` | `all_channels`) and free-form `routingHints`. When a notify-mode schedule fires, this metadata flows through the notification signal into a post-decision enforcement step (`enforceRoutingIntent()` in `decision-engine.ts`) that overrides the LLM's channel selection to match the requested coverage, so one reminder can reach several channels. See [Scheduling](docs/architecture/scheduling.md) for the full trigger-time data flow.

### Channel Delivery

The daemon sends to external channels itself, calling each provider's API through the send modules in `src/messaging/providers/<channel>/`; nothing goes through the gateway.

- **Vellum (always connected)**: SSE via the daemon's broadcast mechanism. The `VellumAdapter` emits a `notification_intent` message with rendered copy and optional `deepLinkMetadata` (includes `conversationId` for conversation navigation and `messageId` for message-level scroll anchoring).
- **Platform (always connected)**: the `PlatformPushAdapter` posts the notification to the platform's `/v1/assistants/{id}/push/dispatch/` endpoint for native mobile push. Without platform credentials the delivery is recorded as failed.
- **Telegram (when the guardian has a chat ID)**: the `TelegramAdapter` calls the Telegram Bot API through `telegram-bot/send.ts`. Approval cards carry inline keyboard buttons and fall back to plain text with typed-reply instructions if the rich send fails.
- **Slack (when the guardian's chat is a DM)**: the `SlackAdapter` posts through `slack/send.ts`. Only `D`-prefixed DM channels qualify, so a binding made from a shared channel never receives notifications.
- **Discord (when the guardian binding names a user)**: the `DiscordAdapter` opens the guardian's DM through the Discord REST API and sends through `discord/send.ts`.
- **iMessage (when the guardian's chat is the one the enabled channel is set up for)**: the `IMessageAdapter` texts the guardian's direct chat. An approval or question arrives as text plus a poll of its options, or with typed-reply instructions when there is no poll.

Connected channels are resolved at signal emission time by `getConnectedChannels()` in `emit-signal.ts`, from the guardian delivery list (`getGuardianDelivery()`): vellum and platform are always included, and Telegram, iMessage, Slack, and Discord are included only when that list gives the guardian a deliverable endpoint on the channel.

**Key modules:**

| Module                                                   | Purpose                                                                                                                               |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `assistant/src/channels/config.ts`                       | Channel policy registry — single source of truth for per-channel notification behavior                                                |
| `assistant/src/notifications/emit-signal.ts`             | Single entry point for all producers; orchestrates the full pipeline; runs the source-active pre-decision gate                        |
| `assistant/src/notifications/decision-engine.ts`         | LLM-based routing decisions with deterministic fallback                                                                               |
| `assistant/src/notifications/deterministic-checks.ts`    | Post-decision hard invariant checks (schema, dedupe, channel availability, copy quality)                                              |
| `assistant/src/notifications/broadcaster.ts`             | Dispatches decisions to channel adapters; emits `notification_conversation_created` SSE event (creation-only)                         |
| `assistant/src/notifications/conversation-pairing.ts`    | Materializes conversation + message per delivery; executes conversation reuse decisions                                               |
| `assistant/src/notifications/conversation-candidates.ts` | Builds per-channel candidate set of recent conversations for the decision engine                                                      |
| `assistant/src/notifications/adapters/macos.ts`          | Vellum adapter — broadcasts `notification_intent` via SSE with deep-link metadata                                                     |
| `assistant/src/notifications/adapters/platform.ts`       | Platform adapter: posts to the platform push-dispatch endpoint for native mobile push                                                 |
| `assistant/src/notifications/adapters/telegram.ts`       | Telegram adapter: calls the Telegram Bot API through `messaging/providers/telegram-bot/send.ts`                                       |
| `assistant/src/notifications/adapters/slack.ts`          | Slack adapter: posts to the guardian's DM through `messaging/providers/slack/send.ts`                                                 |
| `assistant/src/notifications/adapters/discord.ts`        | Discord adapter: sends to the guardian's DM through `messaging/providers/discord/send.ts`                                             |
| `assistant/src/notifications/adapters/imessage.ts`       | iMessage adapter: texts the guardian's pinned direct chat                                                                             |
| `assistant/src/notifications/destination-resolver.ts`    | Resolves per-channel endpoints from the guardian delivery list (Telegram and Slack chat ID, Discord user ID)                          |
| `assistant/src/notifications/copy-composer.ts`           | Template-based fallback copy when LLM copy is unavailable                                                                             |
| `assistant/src/notifications/preference-extractor.ts`    | Detects preference statements in conversation messages                                                                                |
| `assistant/src/notifications/preferences-store.ts`       | CRUD for user notification preferences                                                                                                |
| `assistant/src/runtime/routes/notification-routes.ts`    | Producer route behind `assistant notifications send`, for notifications the assistant sends on purpose                                |
| `assistant/src/calls/guardian-dispatch.ts`               | Guardian question dispatch that reuses canonical notification pairing and records guardian delivery bookkeeping from pipeline results |

**Audit trail (SQLite):** `notification_events` → `notification_decisions` (with `conversationActions` in validation results) → `notification_deliveries` (with `conversation_id`, `message_id`, `conversation_strategy`, `conversation_action`, `conversation_target_id`, `conversation_fallback_used`)

**Configuration:** `llm.callSites.notificationDecision` (decision engine) and `llm.callSites.preferenceExtraction` (preference extractor) in `config.json`. Both fall back to their shipped call-site defaults when unset.

---

## Storage Summary

The assistant's databases are SQLite in WAL mode, accessed with Drizzle ORM.

| What                                                    | Where                                                             | Format                                                  | Retention                                                                        |
| ------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------- |
| API key                                                 | CES / encrypted file store                                        | Encrypted                                               | Permanent                                                                        |
| Credential secrets                                      | CES / encrypted file store                                        | Encrypted                                               | Until deleted                                                                    |
| Credential records                                      | CES `<cesDataRoot>/metadata.json`                                 | JSON                                                    | Until deleted                                                                    |
| Integration OAuth tokens                                | CES / encrypted file store (via `secure-keys.ts`)                 | Encrypted, refreshed by `src/security/token-manager.ts` | Until disconnected or revoked                                                    |
| Assistant config                                        | `$VELLUM_WORKSPACE_DIR/config.json`                               | JSON                                                    | Permanent                                                                        |
| Conversations & messages                                | `$VELLUM_WORKSPACE_DIR/data/db/assistant.db`                      | SQLite                                                  | Permanent                                                                        |
| Attachments                                             | File on disk, row in `$VELLUM_WORKSPACE_DIR/data/db/assistant.db` | File + SQLite                                           | Permanent                                                                        |
| Schedules & runs                                        | `$VELLUM_WORKSPACE_DIR/data/db/assistant.db`                      | SQLite                                                  | Permanent; supports cron and RRULE syntax                                        |
| Watchers & events                                       | `$VELLUM_WORKSPACE_DIR/data/db/assistant.db`                      | SQLite                                                  | Permanent, cascade on watcher delete                                             |
| Call sessions, events, pending questions                | `$VELLUM_WORKSPACE_DIR/data/db/assistant.db`                      | SQLite                                                  | Permanent, cascade on session delete                                             |
| Notification events, decisions, deliveries, preferences | `$VELLUM_WORKSPACE_DIR/data/db/assistant.db`                      | SQLite                                                  | Permanent; events deduplicated by dedupeKey                                      |
| Memory segments, summaries, graph, embeddings           | `$VELLUM_WORKSPACE_DIR/data/db/assistant-memory.db`               | SQLite                                                  | Permanent                                                                        |
| Memory job queue                                        | `$VELLUM_WORKSPACE_DIR/data/db/assistant-memory.db`               | SQLite                                                  | Completed jobs persist                                                           |
| Vector index                                            | `$VELLUM_WORKSPACE_DIR/data/qdrant`                               | Qdrant                                                  | Permanent                                                                        |
| LLM request logs                                        | `$VELLUM_WORKSPACE_DIR/data/db/assistant-logs.db`                 | SQLite                                                  | `memory.cleanup.llmRequestLogRetentionMs`                                        |
| Telemetry events                                        | `$VELLUM_WORKSPACE_DIR/data/db/assistant-telemetry.db`            | SQLite                                                  | Until flushed, aged out or opted out                                             |
| Workspace files                                         | `$VELLUM_WORKSPACE_DIR`                                           | Real filesystem tree                                    | Persistent across sessions                                                       |
| Proxy CA and leaf certs                                 | `{dataDir}/proxy-ca/`, leaf certs under `issued/`                 | PEM files                                               | Validity set in `src/outbound-proxy/certs.ts`; leaf certs re-issued on CA change |
| Proxy sessions                                          | In-memory (`packages/egress-proxy/src/session-core.ts`)           | Map                                                     | Ephemeral; idle timeout, cleared on shutdown                                     |
| Active call controllers                                 | In-memory (`src/calls/call-state.ts`)                             | Map                                                     | Ephemeral; cleared on call end                                                   |
| Trust rules & approval thresholds                       | Gateway database                                                  | SQLite                                                  | Permanent                                                                        |
| Channel identities, access state & guardian bindings    | Gateway database                                                  | SQLite                                                  | Permanent; revoked and blocked entries retained                                  |
| Channel verification sessions                           | Gateway database                                                  | SQLite                                                  | Permanent; consumed/expired sessions retained                                    |
| Guardian requests & deliveries                          | Gateway database                                                  | SQLite                                                  | Permanent; decision outcome retained                                             |
| Contact invites                                         | Gateway database                                                  | SQLite                                                  | Permanent; token hash stored, raw token never persisted                          |

### Sensitive Tool Output Placeholder Substitution

Some tool outputs contain values that must reach the user's final reply but should never be visible to the LLM (e.g., invite tokens). The system handles this with a three-stage pipeline:

1. **Directive extraction** (`src/tools/sensitive-output-placeholders.ts`): Tool output may include `<vellum-sensitive-output kind="invite_code" value="<raw>" />` directives. The executor strips directives, replaces raw values with deterministic placeholders (`VELLUM_ASSISTANT_INVITE_CODE_<shortId>`), and attaches `sensitiveBindings` metadata to the tool result.

2. **Placeholder-only model context**: The agent loop stores placeholder->value bindings in a per-run `substitutionMap`. Tool results sent to the LLM contain only placeholders — the model generates conversational text referencing them without ever seeing the real values.

3. **Post-generation substitution** (`src/agent/loop.ts`): Before emitting streamed `text_delta` events and before building the final `assistantMessage`, all placeholders are deterministically replaced with their real values. The substitution is chunk-safe for streaming (buffering partial placeholder prefixes across deltas).

Key files: `src/tools/sensitive-output-placeholders.ts`, `src/tools/executor.ts` (extraction hook), `src/agent/loop.ts` (substitution), `src/config/bundled-skills/contacts/SKILL.md` (invite flow adoption).

### Notifications

For full notification developer guidance and lifecycle details, see [`assistant/src/notifications/README.md`](src/notifications/README.md).

### Assistant Identity Boundary

The daemon uses a single fixed internal scope constant — `DAEMON_INTERNAL_ASSISTANT_ID` (`'self'`), exported from `src/runtime/assistant-scope.ts` — for all assistant-scoped storage and routing within the daemon process. Public/external assistant IDs (e.g., those assigned during hatch, invite links, or platform registration) are an **edge concern** owned by the gateway and platform layers.

**Boundary rule:** Daemon code must never derive internal scoping decisions from externally-provided assistant IDs. When a daemon path needs an assistant scope and none is provided, it defaults to `DAEMON_INTERNAL_ASSISTANT_ID`. The gateway is responsible for mapping public assistant IDs to internal routing before forwarding requests to the daemon.

**Key files:**

| File                                                | Purpose                                         |
| --------------------------------------------------- | ----------------------------------------------- |
| `src/runtime/assistant-scope.ts`                    | Exports `DAEMON_INTERNAL_ASSISTANT_ID` constant |
| `src/__tests__/assistant-id-boundary-guard.test.ts` | Guard tests enforcing the identity boundary     |

### Canonical Trust-Context Model

`TrustClass` is the single vocabulary for actor trust classification across all channels and runtime paths: `'guardian'`, `'trusted_contact'`, `'unverified_contact'`, or `'unknown'`. The gateway decides it, and `packages/gateway-client/src/trust-verdict-contract.ts` defines it. What each class may do is resolved in one place, `resolveCapabilities()` (`src/runtime/capabilities.ts`), which treats any unrecognized value as `unknown`.

**`TrustContext`** (in `src/daemon/trust-context-types.ts`) is the single runtime carrier for trust state on channel-originated turns. It carries `trustClass`, guardian identity fields, and requester metadata. `guardianPrincipalId` is optional but never `null`.

**Explicit trust gates:** `trustClass` is a **required** field in `ToolContext` (in `src/tools/types.ts`). Every tool execution must carry a trust classification, so trust-gated tool policies (guardian control-plane restrictions, host-tool blocking for untrusted actors) cannot be bypassed by omitting it.

**Guardian bindings** (`GuardianBinding` in `src/runtime/channel-verification-service.ts`) are read from the gateway. Their `guardianPrincipalId` is `null` when the gateway row carries no principal. Callers must treat that as unresolved, never as an empty principal.

**Strict retry sweep parsing:** The channel retry sweep (`src/runtime/channel-retry-sweep.ts`) uses `parseTrustRuntimeContext()`, which accepts only the canonical trust classes. A stored payload whose trust context has no valid `trustClass` is marked as failed and never replayed with inferred trust, to prevent silent privilege escalation. After `RETRY_MAX_ATTEMPTS` an event is dead-lettered and no longer retried; once repaired, `replayDeadLetters()` (`src/persistence/delivery-status.ts`) queues it again. When the trust context is entirely absent, the sweep uses an explicit `'unknown'`, so replay never proceeds without a trust classification.

**Key files:**

| File                                                    | Purpose                                             |
| ------------------------------------------------------- | --------------------------------------------------- |
| `packages/gateway-client/src/trust-verdict-contract.ts` | `TrustClass` definition                             |
| `src/daemon/trust-context-types.ts`                     | `TrustContext` type definition                      |
| `src/runtime/capabilities.ts`                           | `resolveCapabilities()`                             |
| `src/tools/types.ts`                                    | `ToolContext.trustClass` (required trust gate)      |
| `src/runtime/channel-retry-sweep.ts`                    | Strict `trustClass` parser for retry sweep          |
| `src/runtime/channel-verification-service.ts`           | `GuardianBinding` and guardian delivery reads       |
| `src/__tests__/trust-context-guards.test.ts`            | Guard tests enforcing trust-context type invariants |

### TTS Provider Abstraction (`services.tts`)

All text-to-speech (in-app message playback, live voice, and phone calls) goes through a catalog-driven, provider-agnostic abstraction in `src/tts/`.

**Provider definitions:** `TTS_PROVIDER_IDS` in `types.ts` is the closed list of provider IDs. Each `providers/<id>-provider.ts` exports one complete `TtsProviderDefinition`: identity and display metadata, call mode, capabilities, secret requirements, and the runtime adapter. `provider-catalog.ts` collects them, and the compiler rejects an ID without a definition. There is no runtime registration step. Callers use `getCatalogProvider()`, `listCatalogProviders()`, and `getTtsProvider()` instead of hardcoding provider IDs.

**Client artifact:** `meta/tts-provider-catalog.json` holds the subset of metadata used for display and setup. Guard tests fail if it drifts from the catalog.

**Provider interface (`types.ts`):** Every provider implements `TtsProvider`:

- `id`: unique provider identifier
- `capabilities`: static capability advertisement (`supportsStreaming`, `supportedFormats`)
- `synthesize(request)`: buffer-oriented synthesis (required)
- `synthesizeStream?(request, onChunk)`: optional chunk-level streaming for real-time use cases

The `TtsUseCase` discriminator (`"phone-call"` or `"message-playback"`) lets providers tailor format, latency, and quality trade-offs per product surface.

**Config:** `services.tts.provider` names the active provider (`"vellum"` is the platform-managed one) and `services.tts.providers.<id>` holds each provider's settings. `resolveTtsConfig()` (`tts-config-resolver.ts`) returns the active provider with its settings.

**Synthesis (`synthesize-text.ts`):** `synthesizeText()` resolves the configured provider, looks up its adapter in the catalog, and delegates to it.

**Phone calls:** Phone calls run on the media-stream transport, where the daemon synthesises speech via the effective TTS provider (the configured one after managed-speech defaulting, `resolveEffectiveSpeechProviders`, the same substitution live voice makes) and transcodes it to mu-law frames (`media-stream-output.ts`). Two catalog fields shape this path:

- `callMode`, read by `resolveCallStrategy()` (`src/calls/tts-call-strategy.ts`): `native-twilio` sends spoken text through `sendTextToken()`, which the transport synthesizes through daemon TTS. `synthesized-play` synthesizes through the provider's API and streams the audio through the audio store and `sendPlayUrl()`.
- `mediaStreamPlayback.outputFormat`: whether the provider can produce the raw PCM this transport needs. `resolveTelephonyTtsCapability()` (`src/calls/telephony-tts-capability.ts`) combines it with credential availability into a playable / not-playable verdict, and the call TTS resolver falls back to a credentialed playable provider rather than producing silence.

**Adding a new TTS provider:**

1. Add its ID to `TTS_PROVIDER_IDS` in `src/tts/types.ts`. The compiler then points at the missing catalog wiring.
2. Create `src/tts/providers/<id>-provider.ts` exporting a `TtsProviderDefinition`, and list it in `src/tts/provider-catalog.ts`.
3. Add its settings schema to `TtsProvidersSchema` in `src/config/schemas/tts.ts`. A missing entry is an error at startup.
4. Add a matching entry to `meta/tts-provider-catalog.json`.

**Key source files:**

| File                                                     | Purpose                                            |
| -------------------------------------------------------- | -------------------------------------------------- |
| `src/tts/types.ts`                                       | Provider IDs and core domain types                 |
| `src/tts/provider-definition.ts`                         | `TtsProviderDefinition` and catalog metadata types |
| `src/tts/provider-catalog.ts`                            | Canonical provider catalog and lookups             |
| `src/tts/providers/`                                     | Provider modules, one per ID                       |
| `src/tts/tts-config-resolver.ts`                         | `resolveTtsConfig()`                               |
| `src/tts/synthesize-text.ts`                             | `synthesizeText()` entry point                     |
| `src/config/schemas/tts.ts`                              | Zod schema for the `services.tts` config block     |
| `src/calls/tts-call-strategy.ts`                         | Resolves call mode from the catalog                |
| `meta/tts-provider-catalog.json`                         | Client artifact                                    |
| `src/tts/__tests__/provider-catalog-consistency.test.ts` | Guard: catalog and client artifact agree           |

### Managed Profiler Runtime

Managed cloud assistants use Bun's built-in CPU and heap profiling to capture runtime performance data. The profiler subsystem consists of a persistent on-disk run store, a retention/pruning sweep, and HTTP routes for remote management.

**Bun profiler flags:** Managed containers activate profiling by setting `VELLUM_PROFILER_MODE` (e.g. `cpu`, `heap`, `cpu+heap`) and `VELLUM_PROFILER_RUN_ID` environment variables before boot. Bun writes profiler artifacts (`.cpuprofile`, `.heapsnapshot`, markdown summaries) into the run directory.

**Directory contract:**

```
<workspace>/data/profiler/
  runs/
    <runId>/
      manifest.json          — run metadata (status, timestamps, byte count)
      profile.cpuprofile     — Bun CPU profile output
      profile-summary.md     — Bun-generated markdown summary
      *.heapsnapshot          — Bun heap profile output (when heap mode active)
```

Each profiler run lives in its own sub-directory under `<workspace>/data/profiler/runs/<runId>/`. A `manifest.json` in each run directory records metadata: status (`active` or `completed`), creation/update timestamps, and total byte count. The active run (identified by `VELLUM_PROFILER_RUN_ID`) is never pruned.

**Retention budgets:** On daemon startup and after explicit cleanup operations, the profiler sweep enforces three budgets:

| Budget                                | Env var                       | Default |
| ------------------------------------- | ----------------------------- | ------- |
| Max total bytes across all runs       | `VELLUM_PROFILER_MAX_BYTES`   | 500 MB  |
| Max number of completed runs retained | `VELLUM_PROFILER_MAX_RUNS`    | 10      |
| Minimum free disk space               | `VELLUM_PROFILER_MIN_FREE_MB` | 200 MB  |

Completed runs are pruned oldest-first until all budgets are satisfied. The active run is never deleted, even if it alone exceeds the byte budget.

**Runtime HTTP endpoints (gateway-only, `internal.write` scope):**

| Method   | Endpoint                          | Description                                                                      |
| -------- | --------------------------------- | -------------------------------------------------------------------------------- |
| `GET`    | `/v1/profiler/runs`               | List all profiler runs with manifest metadata, sorted newest-first               |
| `GET`    | `/v1/profiler/runs/:runId`        | Detail view: manifest metadata, Bun markdown summary, active/retention state     |
| `POST`   | `/v1/profiler/runs/:runId/export` | Package a single run directory as a tar.gz bundle (same size cap as log exports) |
| `DELETE` | `/v1/profiler/runs/:runId`        | Delete a completed run; rejects active run deletion; recalculates disk budget    |

These endpoints allow the platform (via vembda proxy) to enumerate, inspect, export, and clean up profiler runs without opening a shell on the assistant pod.

**Key files:**

| File                                       | Purpose                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------ |
| `src/daemon/profiler-run-store.ts`         | Manifest management, rescan, retention sweep                             |
| `src/runtime/routes/profiler-routes.ts`    | HTTP route handlers for profiler run management                          |
| `src/runtime/routes/archive-utils.ts`      | Shared tar.gz creation and size-cap utilities                            |
| `src/config/env-registry.ts`               | Profiler env var accessors (`getProfilerRunId`, `getProfilerMode`, etc.) |
| `src/util/platform.ts`                     | Profiler directory path helpers                                          |
| `src/__tests__/profiler-run-store.test.ts` | Profiler store unit tests                                                |
| `src/__tests__/profiler-routes.test.ts`    | Profiler HTTP route tests                                                |

### LLM Provider Transport — OpenAI Responses API

OpenAI inference uses the **Responses API** (`client.responses.stream()`), not the Chat Completions API. OpenAI-compatible providers (OpenRouter, Fireworks, Ollama) continue to use the chat-completions transport.

**Transport split:**

| Provider key | Transport class           | API surface                 |
| ------------ | ------------------------- | --------------------------- |
| `openai`     | `OpenAIResponsesProvider` | `client.responses.stream()` |
| `openrouter` | `OpenRouterProvider`      | `chat.completions.create()` |
| `fireworks`  | `FireworksProvider`       | `chat.completions.create()` |
| `ollama`     | `OllamaProvider`          | `chat.completions.create()` |

The registry (`src/providers/registry.ts`) imports `OpenAIResponsesProvider` from `openai/client.ts` and wires it to the `openai` key. The chat-completions transport (`OpenAIChatCompletionsProvider`) remains available for OpenAI-compatible providers that implement the Chat Completions API.

Both transports produce the same `ProviderResponse` contract so downstream code (agent loop, context management, conversation history) is transport-agnostic.

**Key files:**

| File                                                   | Purpose                                                              |
| ------------------------------------------------------ | -------------------------------------------------------------------- |
| `src/providers/openai/responses-provider.ts`           | Responses API transport (streaming, tool calls, usage mapping)       |
| `src/providers/openai/chat-completions-provider.ts`    | Chat Completions transport (OpenAI-compatible providers)             |
| `src/providers/openai/client.ts`                       | Re-exports both transports + `validateOpenAIApiKey()`                |
| `src/providers/registry.ts`                            | Provider initialization (wires `openai` → `OpenAIResponsesProvider`) |
| `src/__tests__/openai-responses-cutover-guard.test.ts` | CI guard preventing chat-completions regression in OpenAI path       |
