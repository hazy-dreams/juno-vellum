# Vellum Assistant — Architecture

This file is the cross-system architecture index. Detailed designs live in domain docs close to code ownership.

## Architecture Docs

| Domain                                      | Architecture Doc                                                                                   |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Assistant runtime                           | [`assistant/ARCHITECTURE.md`](assistant/ARCHITECTURE.md)                                           |
| Gateway ingress/webhooks                    | [`gateway/ARCHITECTURE.md`](gateway/ARCHITECTURE.md)                                               |
| Browser extension                           | [`clients/chrome-extension/README.md`](clients/chrome-extension/README.md)                         |
| Clients (web, iOS, Android, macOS, Windows) | [`clients/README.md`](clients/README.md)                                                           |
| Mobile document chat session                | [`clients/web/docs/DOCUMENT_CHAT.md`](clients/web/docs/DOCUMENT_CHAT.md)                           |
| Native live camera sampling                 | [`clients/android/README.md`](clients/android/README.md#live-camera-sampling)                      |
| Conversation assets                         | [`clients/web/docs/CONVERSATION_ASSETS.md`](clients/web/docs/CONVERSATION_ASSETS.md)               |
| Public docs site (`clients/docs`)           | [`clients/docs/README.md`](clients/docs/README.md)                                                 |
| Assistant memory deep dive                  | [`assistant/docs/architecture/memory.md`](assistant/docs/architecture/memory.md)                   |
| Assistant integrations deep dive            | [`assistant/docs/architecture/integrations.md`](assistant/docs/architecture/integrations.md)       |
| Plugin marketplace and bundled packages     | [`docs/plugin-marketplace.md`](docs/plugin-marketplace.md)                                         |
| Assistant scheduling deep dive              | [`assistant/docs/architecture/scheduling.md`](assistant/docs/architecture/scheduling.md)           |
| Assistant security deep dive                | [`assistant/docs/architecture/security.md`](assistant/docs/architecture/security.md)               |
| Transcript mode sessions                    | [`assistant/docs/mode-sessions.md`](assistant/docs/mode-sessions.md)                               |
| Trusted contact access design               | [`assistant/docs/trusted-contact-access.md`](assistant/docs/trusted-contact-access.md)             |
| Trusted contacts operator runbook           | [`assistant/docs/runbook-trusted-contacts.md`](assistant/docs/runbook-trusted-contacts.md)         |
| Environment and data layout                 | [Environment and Data Layout](#environment-and-data-layout) (this file)                            |
| Multi-local instance isolation              | [Multi-Local Instance Isolation](#multi-local-instance-isolation) (this file)                      |
| Docker volume architecture                  | [Docker Volume Architecture](#docker-volume-architecture) (this file)                              |
| Web search failure normalization            | [Web Search Failure Normalization](#web-search-failure-normalization) (this file)                  |
| Workflow orchestration engine               | [Workflow Orchestration Engine](#workflow-orchestration-engine) (this file)                        |
| Subagents and the browsing helper           | [Subagents and the Browsing Helper](#subagents-and-the-browsing-helper) (this file)                |
| Watch sessions                              | [Watch Sessions](#watch-sessions) (this file)                                                      |
| Screen annotation                           | [Screen Annotation](#screen-annotation) (this file)                                                |
| Completion notifications                    | [Completion Notifications](#completion-notifications) (this file)                                  |
| From me chat notifications                  | [From Me Chat Notifications](#from-me-chat-notifications) (this file)                              |
| Notification sender avatars                 | [Notification Sender Avatars](#notification-sender-avatars) (this file)                            |
| Workflow authoring guide                    | [`assistant/docs/workflows.md`](assistant/docs/workflows.md)                                       |
| Workflow manual testing runbook             | [`assistant/docs/workflows-testing.md`](assistant/docs/workflows-testing.md)                       |
| Vellum Doctor                               | [`assistant/docs/vellum-doctor.md`](assistant/docs/vellum-doctor.md)                               |

## Cross-Cutting Invariants

- Public ingress is gateway-only; external webhook/API routes are implemented in `gateway/` and forwarded internally.
- Stored credentials reach an outbound call through the `CredentialBroker` (`assistant/src/tools/credentials/broker.ts`), an OAuth connection, or the script proxy that injects them into a shell command's requests (`credential_ids` on `bash`), not through manual token plumbing. See [Credential Storage and Secret Security](assistant/docs/architecture/security.md#credential-storage-and-secret-security).
- Production LLM calls go through the provider abstraction, not provider SDKs in feature code.
- Transcript mode sessions use one conversation-owned coordinator to connect guarded computer-use, browser, and camera sources to immutable message membership. Source retirement stops future claims while captured turns and accepted frame writes settle. Durable lifecycle and display-boundary writes use compare-and-swap revisions. Startup recovery interrupts leftover active records while preserving last confirmed activity and unknown end; an auxiliary recovery failure disables tracking for that boot while ordinary assistant work remains available. Tracking errors are isolated from authorized actions and accepted content. History batches session descriptors with messages, uses the existing conversation-messages invalidation path, and reconciles revisions in the client query cache. See [`assistant/docs/mode-sessions.md`](assistant/docs/mode-sessions.md).
- Google-style MCP approval forms use the existing question card: in the app, or through the guardian-request pipeline on channels that take question cards (Telegram, Slack, iMessage).
  Approval choices return to the requesting server only; they do not update Vellum's local trust rules.
  See [MCP tool approvals](assistant/docs/architecture/integrations.md#mcp-tool-approvals).
- Plugin-declared remote MCP servers store OAuth records under `mcp-plugin/v1/<plugin>/<server>/<endpoint-digest>/<leaf>`, where plugin and server segments are base64url encoded and the SHA-256 endpoint digest covers the transport type plus the canonical URL without its fragment. The runtime public server id is presentation and routing state, not credential identity. Workspace MCP servers keep the existing `mcp:<serverId>:<leaf>` keys. This isolates plugin credentials by installed owner, original `mcp.json` key, and endpoint while leaving persisted workspace files unchanged. Plugin uninstall deletes the exact owner prefix when credential storage is reachable. If storage is unavailable, current `mcp.json` or install-fingerprint evidence blocks removal; without that evidence, removal succeeds with a warning because older credentials cannot be verified. An upgrade that removed both the declaration and its recorded fingerprint is indistinguishable from a plugin that never declared MCP, so historical keys may remain after offline removal.
- The macOS and Windows Electron shells share platform-neutral window security, IPC validation, origin checks, and preload capability registration through `@vellumai/electron-desktop`, plus native helper process and JSON-RPC lifecycle through `@vellumai/native-sidecar`. Each client keeps platform lifecycle and native features in its own adapter modules under `clients/<platform>/src/`. Both preloads implement the same `VellumBridge` contract (`packages/ipc-contract`); a surface only one shell can back is optional there and documented in [`clients/windows/docs/parity-matrix.md`](clients/windows/docs/parity-matrix.md), which `clients/windows/src/preload/bridge-parity.test.ts` enforces against the macOS preload.
- Packaged Windows startup provisions a user-scoped CLI runtime from
  `resources/cli-runtime`. Versioned installs and one fallback live under
  Electron `userData`; a small channel-scoped launcher under
  `%LOCALAPPDATA%\Vellum*\bin` delegates to the selected runtime. Long-lived
  service executables stay in the versioned runtime, and the user PATH
  registry change is broadcast to the Windows shell. See
  [`clients/windows/README.md`](clients/windows/README.md#packaged-cli-provisioning).
- Notification producers emit through `emitNotificationSignal()` to preserve decisioning and audit invariants. Reminder routing metadata (`routingIntent`, `routingHints`) flows through the signal and is enforced post-decision to control multi-channel fanout. The decision engine produces per-channel conversation actions (`start_new` / `reuse_existing`) validated against a candidate set; `notification_conversation_created` is emitted only on actual creation, not on reuse.
- Memory extraction/recall must enforce actor-role provenance gates for untrusted actors.
- **Credential Execution Service (CES)** is a separate top-level package (`credential-executor/`) and a separate process, or a separate container in Docker mode, that owns credential storage. It serves secret values and non-secret credential records (identity and policy) through one RPC contract, `CesRpcMethod` in `packages/service-contracts/src/rpc.ts`. The assistant communicates with CES via Unix-socket (or Windows named-pipe) RPC in every environment. In Docker mode, the gateway reads credentials via the CES HTTP API (`CES_CREDENTIAL_URL`), authenticated with `CES_SERVICE_TOKEN`; the assistant uses that HTTP API only as failover if the RPC transport dies. A gateway without `CES_CREDENTIAL_URL` reads the encrypted store in the instance's `protected/` directory. Shared contract types, credential-storage abstractions, and typed service clients live in private packages under `packages/`. These are the only allowed shared-code path; direct source imports between `assistant/` and `credential-executor/` remain banned:
  - `@vellumai/service-contracts`: CES wire-protocol schemas (RPC methods, handshake types, Zod validators) and other contracts shared across services. Service code imports an explicit domain subpath such as `@vellumai/service-contracts/credential-rpc`, never the package root.
  - `@vellumai/credential-storage`: Credential-storage abstractions shared by assistant and CES.
  - `@vellumai/egress-proxy`: Outbound proxy session management behind the assistant's script proxy (`assistant/src/tools/network/script-proxy/`).
  - `@vellumai/gateway-client`: Assistant-to-gateway IPC contracts, IPC client, and HTTP delivery helpers.
  - `@vellumai/assistant-client`: Gateway-to-assistant HTTP proxy forwarding and WebSocket upstream helpers.
  - `@vellumai/ces-client`: HTTP and RPC clients for calling CES (credential CRUD, log export, RPC handshake and envelope).

  Credential key files (`keys.enc`, `store.key`) are stored on the CES security volume (`/ces-security`) in Docker mode; no other container has access to this volume. On a bare-metal install they sit under the instance's `protected/` directory with the user's own file permissions, so `host_bash` is outside the CES isolation boundary.

- Trusted contact ingress ACL is channel-agnostic; identity binding adapts per channel (chat ID, E.164 phone, external user ID) without channel-specific branching.
- The desktop host-proxy bridge (`packages/electron-desktop/src/host-proxy/router.ts`) connects only to assistants whose gateway listens on a loopback port of this machine: `local` and `docker` lockfile entries with a recorded `resources.gatewayPort`. Paired lockfile entries retain their desktop data-plane routing, but the app does not open `/v1/events` or result-posting connections that expose the computer's host tools to paired assistants.
- **Assistant feature flags** control skill availability at runtime. The canonical key format is simple kebab-case (e.g., `app-control`). All declared flags live in the unified registry at `meta/feature-flags/feature-flag-registry.json`, scoped by `scope` (`assistant`, `client`, or `both`). Labels come from the registry. `meta/sync-bundled-copies.ts` writes the bundled copies the assistant, gateway, and web app load. The gateway owns the `/v1/feature-flags` REST API and the IPC `get_feature_flags` method (see [`gateway/ARCHITECTURE.md`](gateway/ARCHITECTURE.md)); the assistant resolves effective flag state via IPC to the gateway socket (`gateway.sock`); see [`assistant/ARCHITECTURE.md`](assistant/ARCHITECTURE.md). When a flag is OFF, the corresponding skill is excluded from all exposure surfaces: client skill lists, system prompt catalog, `skill_load`, runtime tool projection, and included child skills. Guard tests enforce that all flag keys in code use the canonical format and that all referenced flags are declared in the unified registry.
- **Safe storage limits** protect the workspace volume. When workspace disk usage reaches the critical threshold (`DISK_PRESSURE_THRESHOLD_PERCENT`) and little free space is left, the assistant enters storage cleanup mode: background work is skipped, remote ingress including trusted-contact messages is blocked, local guardian turns get cleanup-specific runtime instructions, and clients must show acknowledgement/status UI until enough space is freed or the guardian explicitly overrides the lock. See [Safe Storage Limits](#safe-storage-limits).
- **Tool approvals** compare a risk with a threshold. The gateway classifies each tool call (`classify_risk` IPC), applying the guardian's trust rules to the tools it classifies, and the assistant auto-approves calls at or below the auto-approve threshold for the current context (`assistant/src/permissions/approval-policy.ts`); a call above it prompts, or is denied when nobody can answer. Sandbox `bash` commands the registry marks `sandboxAutoApprove` run at any threshold but `none`. Threshold and risk rules never widen who may act: a sensitive tool called on behalf of someone other than the guardian needs a guardian grant, a per-contact auto-approve threshold or a per-room permission level can lift that for some workspace-confined tools (only the contact threshold reaches sandbox `bash`), and neither lifts it for tools that reach the host. An actor with no established identity is denied (`assistant/src/tools/tool-approval-handler.ts`). See [`assistant/docs/architecture/security.md`](assistant/docs/architecture/security.md#permission-and-trust-security-model).
- **Workflow orchestration**: the assistant authors JS/TS scripts that run in a QuickJS-WASM sandbox and fan out to parallel ephemeral leaf agents. Scripts get **hooks only** (no filesystem, network, process, or ambient capabilities) because a script may be authored after the assistant has read untrusted content. The per-run **capability declaration is the single consent point** (no per-call approval prompts inside a run), and the only runaway guard is the per-run **agent cap** (`maxAgentsPerRun`); there is no dollar kill-switch by design. Scripts must be deterministic (no `Date.now`/`Math.random`/argless `new Date()`) so a journaled run can resume after a restart by replaying the unchanged call prefix. See [Workflow Orchestration Engine](#workflow-orchestration-engine) and [`assistant/docs/workflows.md`](assistant/docs/workflows.md).
- **Context overflow resilience**: The session loop implements a deterministic overflow convergence pipeline that recovers from context-too-large failures without surfacing errors to users. A preflight budget check catches overflow before provider calls; a tiered reducer (forced compaction, tool-result truncation, media stubbing, injection downgrade) iteratively shrinks the payload; and when all tiers are exhausted the overflow policy resolver auto-compresses the latest turn with no user prompt. This applies equally to interactive and non-interactive sessions. Setting `contextWindow.overflowRecovery.interactiveLatestTurnCompression` to `"drop"` opts interactive sessions out, and `contextWindow.overflowRecovery.nonInteractiveLatestTurnCompression: "drop"` opts non-interactive/background sessions out independently; either short-circuits to a graceful failure for that session type; setting `contextWindow.overflowRecovery.enabled: false` also yields a graceful failure. Config lives under `contextWindow.overflowRecovery`. Conversations whose harness compacts its own session (Claude, and ChatGPT chats Codex holds) skip this pipeline and Vellum's automatic compaction (see [Self-Compacting Harnesses](assistant/ARCHITECTURE.md#self-compacting-harnesses)). See [`assistant/ARCHITECTURE.md`](assistant/ARCHITECTURE.md#context-overflow-recovery) for the full design.
- **Embedding-dimension reconciliation**: The embedding dimension is a committed property of the Qdrant collection, derived from the backend that built it. At daemon startup `reconcileEmbeddingIdentity` probes the configured backend and reconciles the committed dimension confirm-before-destroy: backend down → defer (recall degrades to empty results, surfaced via `memory_worker_status`'s `embedding.degraded`); no committed dimension → commit the probed dimension and create the collections; match → no-op; mismatch with an explicit provider → migrate (recreate, the only destructive path, gated on a successful probe); mismatch under `auto` → no-op (no thrash on transient backend availability). There is no on-disk provider/dimension migration. See [`assistant/docs/architecture/memory.md`](assistant/docs/architecture/memory.md#boot-time-maintenance).

## Environment and Data Layout

Environments are **namespaces**, not containers. `VELLUM_ENVIRONMENT` selects a path prefix (`vellum` for `production`, `vellum-<env>` for the non-production seeds `dev`, `staging`, `test`, `local`). It does not own data. Data directories are always per-assistant, and the lockfile's `resources.instanceDir` field is the source of truth for any given assistant's on-disk location.

### Per-assistant data directories

Every local assistant's daemon root is `<resources.instanceDir>/.vellum/`. The CLI passes per-instance paths to spawned daemons and gateways via explicit environment variables: `VELLUM_WORKSPACE_DIR` (workspace data), `GATEWAY_SECURITY_DIR` (gateway security state), and `CREDENTIAL_SECURITY_DIR` (CES key stores). `assistant/src/util/platform.ts:vellumRoot` resolves the root from `VELLUM_WORKSPACE_DIR` when set, falling back to `join(homedir(), ".vellum")`. All root-level state (PID file, `.env`, `runtime-port`, `protected/` with its encrypted keys, trust rules, credentials, capability token, etc.) and the workspace directory derive from these helpers.

Allocation of `instanceDir` for new hatches:

| Environment                     | `instanceDir` path                               |
| ------------------------------- | ------------------------------------------------ |
| `production`                    | `$XDG_DATA_HOME/vellum/assistants/<name>/`       |
| non-production (`vellum-<env>`) | `$XDG_DATA_HOME/vellum-<env>/assistants/<name>/` |

There is no "first local" special case: every new hatch goes through the same allocator (`cli/src/lib/assistant-config.ts:allocateLocalResources`) and lands under the XDG multi-instance tree. `~/.vellum/` is never an allocation target; it is only reached via existing lockfile entries whose `instanceDir` is `homedir()`.

### Lockfile

| Environment    | Canonical path                                | Read fallback                             |
| -------------- | --------------------------------------------- | ----------------------------------------- |
| `production`   | `~/.vellum.lock.json`                         | `~/.vellum.lockfile.json` (legacy rename) |
| non-production | `$XDG_CONFIG_HOME/vellum-<env>/lockfile.json` | (none — new path)                         |

The CLI routes all lockfile reads/writes through `cli/src/lib/environments/paths.ts:getLockfilePath` / `getLockfilePaths` so non-production environments land in the env-scoped XDG config tree. The parent directory is created on first write.

### Config directory (XDG-shared auth state)

| Environment    | Config dir                       |
| -------------- | -------------------------------- |
| `production`   | `$XDG_CONFIG_HOME/vellum/`       |
| non-production | `$XDG_CONFIG_HOME/vellum-<env>/` |

Platform tokens (`platform-token`), the CLI's guardian device id (`device-id`), and guardian tokens (`assistants/<id>/guardian-token.json`) live under the env-scoped config dir. The CLI reads and writes them (`cli/src/lib/platform-client.ts`, `cli/src/lib/guardian-token.ts`), so `vellum login` and guardian leasing never bleed between environments.

The machine's stable device UUID is a separate file, `device.json`, shared by the CLI (`cli/src/lib/device-id.ts`), the daemon (`assistant/src/util/device-id.ts`), and the Electron app (`packages/electron-desktop/src/device-id.ts`). Production keeps it at `~/.vellum/device.json`; non-production environments keep it in the config dir above. A containerized daemon does not share the host's file.

Paired guardian credentials stay in the trusted host. The renderer sends paired traffic to `/assistant/__gateway-paired/<assistantId>/*` without a bearer. The Electron main process, CLI web host, or Vite development host resolves the paired entry, removes any renderer-provided `Authorization` header, reads or refreshes the guardian token, and injects it only on the remote gateway hop. Renderer-facing guardian-token endpoints reject paired assistant IDs. Packaged Electron gates the custom-protocol route through main-process `WebRequest` frame identity because Chromium omits Origin, Referer, and Fetch Metadata from the `GlobalRequest` delivered to custom protocol handlers.

### Device pairing

Connecting a second machine, a phone, or a tablet to a self-hosted assistant runs on one secret: the device code of a challenge minted on the assistant's gateway. Which side mints the challenge sets the direction. The host mints and approves in one step and hands over a pairing link carrying the code, or the joining device mints for itself and shows a short approval code for the host to approve afterward. Every QR code in the flow renders one of those two, never a credential of its own.

**The pairing link** is the forward direction. `vellum pair` and the desktop **Settings → General → Pair a device** card both mint a remote-web challenge on the assistant's own gateway over loopback and approve it on the spot, because running either one on the host machine _is_ the proof of local presence. `buildRemoteWebPairingUrl` composes the result as `<publicBaseUrl>/assistant/pair#device_code=<code>`, carrying the code in the fragment so it never reaches the wire. By default the QR code is that same link rendered as pixels: scanning it, opening it in a browser, and pasting it into `vellum connect import` are three ways to spend one link. `vellum pair --app` changes what the QR encodes, not what pairing does: `buildAppConnectUrl` composes `<scheme>://connect?url=<base>&code=<device code>` (default scheme `vellum-assistant`) so a scan opens the native app on that same device code, and the command prints the app link plus the https link for a device without the app.

**The approval code** is the reverse direction, for starting at the joining device and getting to the host afterward. Handed a bare `https://host` address instead of a link, the importing device mints its own challenge, displays the short `ABCD-EFGH` user code, and polls. The host approves it with `vellum pair --web-approve <code>` or from the pending-requests list on the Pair a device card. `POST /v1/remote-web/pairing-verification` and the three `/v1/remote-web/pairing-requests` routes are loopback-gated, so approving means being on the host.

`resolvePublicBaseUrl` (`packages/service-contracts/src/remote-web-pairing.ts`) is the validator every surface ends up in, and so the place to change what pairing accepts. It normalizes an address to its base, collapsing a pasted pair-page URL back to the host it names, and refuses loopback, private-network IP literals, plain http, and tunnel-vendor websites. `vellum pair` and the Pair a device card call it directly on the URL they are about to advertise. The importing flow calls `parsePairingAddress`, which wraps it and adds the device code read off the link, so one pasted value can be either a pairing link or a bare address. Hosts POST to whatever address they are handed, so those refusals are the SSRF containment for the whole flow.

The exchange runs in the trusted host, never the renderer. `pairingStart` / `pairingPoll` / `pairingCancel` (`packages/local-mode/src/pair.ts`) hold the device code, the client-generated device id, and the challenge TTL in an in-memory map keyed by an opaque handle, handing callers only `{ handle, userCode, expiresAt, intervalSeconds }`. The opaque handle is what keeps the device code off whatever IPC or loopback boundary a host exposes a session over. `vellum connect import` (`cli/src/commands/connect/import.ts`) drives them in-process; the Electron main process exposes them over IPC as `vellum:localMode:pairing*` (`packages/electron-desktop/src/local-mode.ts`), and the CLI web host (`cli/src/commands/client.ts`) and the Vite development host (`clients/web/vite-plugin-local-mode.ts`) each mirror the same three as loopback `__local/pairing-*` routes, so the renderer never sees more than the handle.

`POST /v1/remote-web/pairing-token` branches on `deviceId`. A browser omits it and receives its refresh token as an `HttpOnly` cookie scoped to the refresh path. A host that sends one receives a device-bound, per-device revocable credential whose `refreshToken` comes back in the response body with no `Set-Cookie`, which is what lets a lockfile writer persist it; the `platform` it declares (`cli`, `desktop`, `ios`, or `android`) is what the host's paired-devices list renders. The response branches on that same device-bound decision, never on whether a cookie path was computed, so a browser exchange cannot quietly start serializing its refresh token into the body if the cookie-path helper ever changes. A gateway predating the branch ignores the unknown field and returns no body refresh token, so the pairing registers access-only and warns that it will expire.

The `deviceId` branch is a considered trade-off rather than a free one. It grants no new _scope_: an approved device code already buys a full guardian-scoped session either way. What it changes is how durable and how exfiltratable the credential is. Before it, the strongest thing a party holding an approved code could read out of the response was the 30-day access token, because the refresh credential was reachable only as an `HttpOnly; Secure; SameSite=Strict` cookie that page script cannot read. With it, that same party can add any `deviceId` and read a rotating refresh token good for up to 365 days, or 90 days idle, straight out of the body. That lands on the pair page specifically, because the device code rides in the URL fragment where script on the assistant's remote-web origin can read it: an XSS or a hostile extension there can mint its own device-bound pair instead of being confined to the cookie path.

Four compensating controls bound it, and each is load-bearing. The device code is single-use and expires in ten minutes, so a stolen exchange spends the code and the real device's exchange then fails, which surfaces the theft. `rotateCredentials` compares the caller's `hashedDeviceId` against the record's and refuses a mismatch, so a refresh token exfiltrated on its own is not redeemable without the matching raw `deviceId`. Both paths record an actor-token row, so both are revocable from the loopback-gated Paired devices list, and the device-bound row is the one carrying a stable client id and a declared `platform` (`cli`, `desktop`, `ios`, or `android`), so the host can tell which machine it is revoking. The route also accepts a `clientReportedName` and the list renders one when the row has it, but no client populates it on this route (`pairingPoll` posts `{ deviceCode, deviceId, platform }`); the rows that carry a name come from `POST /v1/guardian/init`. And the SPA sends only `deviceCode` (`clients/web/src/lib/auth/remote-gateway-session.ts`), so the browser posture is byte-identical to what it was before the branch existed.

### Backwards compatibility

Backwards compatibility lives entirely in the read path — no on-disk migration is performed.

- Existing production lockfile entries with `instanceDir = homedir()` continue to work: the daemon receives `VELLUM_WORKSPACE_DIR = homedir()/.vellum/workspace` and resolves to `~/.vellum/` exactly as before.
- Production writes still go to the legacy `~/.vellum.lock.json` filename; the rename-era `~/.vellum.lockfile.json` is accepted as a read fallback.
- Unknown values of `VELLUM_ENVIRONMENT` (anything outside the seed table) resolve to `vellum` rather than a fabricated `vellum-<garbage>` directory, so misconfiguration degrades gracefully to the production path.

### Mixed local/remote and targeting

The lockfile can contain both local and remote entries side-by-side. Remote entries (`cloud: "gcp"`, `"aws"`, `"vellum"`, `"custom"`) carry connection metadata (`runtimeUrl`, `bearerToken`, etc.) but no `resources` block. `wake` and `sleep` operate on local and Docker entries and refuse the rest. `retire` dispatches per-cloud teardown for every entry except paired ones, which `vellum unpair` removes. CLI commands resolve which instance to target via `resolveTargetAssistant()` in the order: explicit name argument → `activeAssistant` field (set by `vellum use`) → the only assistant in the lockfile.

## Multi-Local Instance Isolation

Multiple local assistant instances can run side-by-side on the same machine, each fully isolated. This enables development, testing, or running multiple assistants concurrently without conflicts.

### Instance directory layout

Each named instance gets its own directory tree. The exact location depends on environment and whether the lockfile entry predates the env-aware allocator (see [Environment and Data Layout](#environment-and-data-layout) for allocation rules). For a production install of two new assistants `alice` and `bob`:

```
~/.vellum.lock.json                                       # Global lockfile
~/.local/share/vellum/assistants/
├── alice/                                                # instanceDir for alice
│   └── .vellum/                                          # Daemon root (vellumRoot())
│       ├── vellum.pid                                    # Daemon PID (duplicated by the CLI on spawn)
│       ├── gateway.pid
│       ├── ngrok.pid
│       ├── runtime-port
│       ├── .env
│       ├── protected/                                    # keys.enc, store.key, gateway.sqlite, ...
│       └── workspace/
│           ├── config.json
│           ├── mcp.json
│           ├── data/
│           │   ├── db/assistant.db
│           │   ├── qdrant/
│           │   └── logs/
│           └── skills/
└── bob/
    └── .vellum/
        └── ...                                           # Same structure as alice
```

An existing production lockfile entry created before env-aware allocation may still have `instanceDir = ~` and all of its state under `~/.vellum/`. That path is preserved via the lockfile read path — no data is moved. Non-production (`vellum-<env>`) hatches use the same layout under `$XDG_DATA_HOME/vellum-<env>/assistants/<name>/`.

All instances are created with explicit names via `vellum hatch --name <name>`.

### Isolation model

Each instance gets its own:

- **`VELLUM_WORKSPACE_DIR`**: Set to `<instanceDir>/.vellum/workspace`. The daemon resolves all workspace state (DB, logs, memory indices) relative to this directory.
- **`GATEWAY_SECURITY_DIR`** / **`CREDENTIAL_SECURITY_DIR`**: Set to `<instanceDir>/.vellum/protected`. The gateway and credential-executor resolve their security state (keys, credentials, and the gateway database that holds trust rules) relative to these directories.
- **`CES_BOOTSTRAP_SOCKET_DIR`**: Set to `<instanceDir>/.vellum/protected/credential-executor`. CES binds `ces.sock` here; the assistant and its children discover the same path. Not derived from `VELLUM_WORKSPACE_DIR`.
- **Daemon port** (`RUNTIME_HTTP_PORT`), **Gateway port** (`GATEWAY_PORT`), **Qdrant port** (`QDRANT_HTTP_PORT`): Allocated by scanning upward from the environment's base port — see "Port allocation" below.
- **PID file**: `<instanceDir>/.vellum/vellum.pid`
- **SQLite database, logs, memory indices**: All under `<instanceDir>/.vellum/workspace/data/`

### Port allocation

`allocateLocalResources()` in `cli/src/lib/assistant-config.ts` takes each service's base port from `getDefaultPorts(env)` and scans upward for the first port that is neither reserved by another local instance nor in use on the machine. Each environment has its own disjoint port window so running prod + non-prod assistants side by side doesn't collide; the concrete numbers live in `packages/environments/src/seeds.ts`. Allocated ports are persisted in the lockfile `resources` field so `wake`/`sleep` restart instances on the same ports.

### Lockfile schema

The production lockfile (`~/.vellum.lock.json`) tracks all instances:

```jsonc
{
  "assistants": [
    {
      "assistantId": "alice",
      "runtimeUrl": "http://localhost:7821",
      "cloud": "local",
      "hatchedAt": "2026-03-04T...",
      "resources": {                    // Present for local entries
        "instanceDir": "~/.local/share/vellum/assistants/alice",
        "daemonPort": 7821,
        "gatewayPort": 7830,
        "qdrantPort": 6333,
        "pidFile": "~/.local/share/vellum/assistants/alice/.vellum/vellum.pid"
      }
    },
    {
      "assistantId": "bob",
      "runtimeUrl": "http://localhost:7822",
      "cloud": "local",
      "resources": { ... }
    }
  ],
  "activeAssistant": "alice"           // Set by `vellum use <name>`
}
```

- `resources` (`LocalInstanceResources`): Present on all local entries. Contains per-instance ports and paths.
- `activeAssistant`: Determines which instance CLI commands target by default.
- Remote assistants (`cloud: "gcp"`, `"aws"`, `"vellum"`, etc.) are unaffected and have no `resources` field.
- Non-production environments use `$XDG_CONFIG_HOME/vellum-<env>/lockfile.json` with the same schema.

## Docker Volume Architecture

Docker instances use dedicated volumes with per-service access boundaries instead of a single shared data volume. This enforces least-privilege: each service only has filesystem access to the data it owns. `DOCKER_STATEFUL_SET_SPEC` in `cli/src/lib/statefulset.ts` is the source of truth for the containers, their volumes, and their environment. The gateway and CES containers share the assistant container's network namespace.

### Volume Layout

```
<instance-name>-workspace       →  /workspace           (assistant: rw, gateway: rw, CES: ro)
<instance-name>-gateway-sec     →  /gateway-security    (gateway only)
<instance-name>-ces-sec         →  /ces-security        (CES only)
<instance-name>-socket          →  /run/ces-bootstrap   (assistant + CES)
<instance-name>-gateway-ipc     →  /run/gateway-ipc     (assistant + gateway)
<instance-name>-assistant-ipc   →  /run/assistant-ipc   (assistant + gateway)
```

- **Workspace volume** (`/workspace`): Shared state — config, conversations, apps, skills, database, logs. Set via `VELLUM_WORKSPACE_DIR=/workspace`. The assistant and gateway have read-write access; the CES mounts it read-only (for config reading).
- **Gateway security volume** (`/gateway-security`): Files private to the gateway container. Only the gateway container mounts this volume. Set via `GATEWAY_SECURITY_DIR=/gateway-security`.
- **CES security volume** (`/ces-security`): Credential encryption keys (`keys.enc`, `store.key`). Only the CES container mounts this volume. Set via `CREDENTIAL_SECURITY_DIR=/ces-security`.
- **Socket volume** (`/run/ces-bootstrap`): Contains `ces.sock`, the Unix domain socket for assistant→CES RPC. Set via `CES_BOOTSTRAP_SOCKET_DIR=/run/ces-bootstrap`.
- **Gateway IPC volume** (`/run/gateway-ipc`): Contains `gateway.sock`, the Unix domain socket used for assistant→gateway IPC calls (feature flags, risk classification, trust rules, contacts). Set via `GATEWAY_IPC_SOCKET_DIR=/run/gateway-ipc`.
- **Assistant IPC volume** (`/run/assistant-ipc`): Contains `assistant.sock` — the Unix domain socket used for gateway→assistant reverse IPC calls. Set via `ASSISTANT_IPC_SOCKET_DIR=/run/assistant-ipc`.

### Cross-Service Access Patterns

In Docker mode (`IS_CONTAINERIZED=true`), services that need data from another service's security domain use IPC or HTTP instead of direct filesystem access:

- **Trust rules**: The gateway owns them in the `trust_rules` table of its SQLite database (`/gateway-security/gateway.sqlite`) and applies them while classifying risk. The assistant lists them over IPC (`trust_rules_list`); clients edit them through the gateway's `/v1/trust-rules` API.
- **Credentials**: The assistant talks to CES over the bootstrap Unix socket (`CES_BOOTSTRAP_SOCKET_DIR`). The gateway still uses the CES HTTP API (`CES_CREDENTIAL_URL`), authenticated with `CES_SERVICE_TOKEN`. The assistant may fail over to that HTTP API if the RPC transport dies. The CES owns the encryption keys at `/ces-security/`.
- **Contacts**: Ownership is split by column, as the comments in `gateway/src/db/schema.ts` spell out. The gateway's `contacts` and `contact_channels` tables hold who a contact is and what each channel may do: role, principal, verification status, policy, and the per-contact auto-approve threshold. The assistant reads those over IPC (`gateway/src/ipc/contact-handlers.ts`). The assistant's own database keeps the context: notes, persona file, contact type, and assistant metadata.

### Shared Signing Key

The gateway and daemon must share the same actor-token signing key so both can mint and verify JWTs. The CLI generates the key at hatch and passes it to both as `ACTOR_TOKEN_SIGNING_KEY`, in Docker and local mode alike, and an upgrade reuses the key it captures from the existing containers, generating one only if none was captured (`cli/src/lib/upgrade-lifecycle.ts`). Both services refuse a malformed value.

- **Gateway** (`loadOrCreateSigningKey()` in `gateway/src/auth/token-service.ts`): uses the environment value, else the key file in `GATEWAY_SECURITY_DIR`, else generates and saves one.
- **Daemon** (`resolveSigningKey()` in `assistant/src/runtime/auth/token-service.ts`): uses the environment value and, outside containers, mirrors it to disk for CLI subprocesses. Without one it logs a warning and loads or creates the key on disk.

For CLI-managed local instances, `resources.signingKey` is host-owned identity state. The CLI injects the same key into the gateway and assistant; the renderer receives a redacted view and cannot write resources or secret fields back through its metadata API.

Wake, local upgrade and archive recovery share `resolveExistingLocalSigningKey()`. A valid host key is authoritative; legacy protected/deprecated files are read-only migration sources only when the host key is absent, and must agree. Ordinary wake/upgrade refuse missing, malformed, inaccessible or conflicting migration state before changing running services. Wake reports `AUTH_IDENTITY_UNAVAILABLE` and an explicit repair command. `wake --repair-guardian` preserves a resolvable key, or warns and generates a replacement when identity cannot be resolved. Only when replacing the key does it stop both services and persist the key before startup. Repair then resets bootstrap and leases credentials; clients may need to authenticate again. The host key remains authoritative over stale legacy files on subsequent wakes. Archive recovery validates identity against staging before destination promotion or registry mutation, and retains its source archive until successful startup.

The existing storage format is retained for compatibility. The assistant's legacy disk synchronization and unmanaged service startup paths remain separate compatibility concerns; this local CLI policy does not change container key injection or managed deployment provisioning.

## System Overview

```mermaid
graph TB
    subgraph CLIENTS["Clients (clients/)"]
        WEB["Web app<br/>React SPA"]
        DESKTOP["macOS, Windows, Linux<br/>Electron shells around the web app"]
        MOBILE["iOS, Android<br/>Capacitor shells around the web app"]
        EXT["Chrome extension"]
    end

    CLI["vellum CLI (cli/)<br/>hatch, wake, upgrade, pair"]
    CHANNELS["Channels<br/>Slack, Telegram, WhatsApp, Discord,<br/>iMessage, email, phone"]

    subgraph GW["Gateway (gateway/)"]
        INGRESS["Public ingress<br/>webhooks, channel sockets,<br/>auth, runtime proxy"]
        GWSTATE["Feature flags, risk classification,<br/>trust rules, contact access"]
        GWDB[("gateway.sqlite")]
    end

    subgraph ASSISTANT["Assistant daemon (assistant/)"]
        RUNTIME["Runtime HTTP API<br/>and event stream"]
        LOOP["Conversations<br/>and agent loop"]
        TOOLS["Tools, skills, plugins,<br/>MCP servers"]
        SUBAGENTS["Subagents<br/>and workflows"]
        BACKGROUND["Schedules, watchers,<br/>notifications"]
        MEMORY["Memory"]
        TRANSPORTS["Channel transports"]
    end

    CES["Credential Execution Service<br/>(credential-executor/)"]
    WORKSPACE[("Workspace<br/>config, SQLite databases, files")]
    QDRANT[("Qdrant")]
    MODELS["Model providers"]

    WEB --> INGRESS
    DESKTOP --> INGRESS
    MOBILE --> INGRESS
    EXT --> INGRESS
    CHANNELS -->|"inbound"| INGRESS
    CLI -.->|"starts and stops"| GW
    CLI -.->|"starts and stops"| ASSISTANT

    INGRESS -->|"HTTP, WebSocket, IPC"| RUNTIME
    LOOP <-->|"gateway.sock"| GWSTATE
    GWSTATE --- GWDB

    RUNTIME --> LOOP
    LOOP --> MODELS
    LOOP --> TOOLS
    LOOP --> SUBAGENTS
    LOOP --> MEMORY
    BACKGROUND --> LOOP
    LOOP --> TRANSPORTS
    TRANSPORTS -->|"outbound"| CHANNELS
    TOOLS -->|"host tools"| DESKTOP

    MEMORY --> QDRANT
    LOOP --> WORKSPACE
    ASSISTANT -->|"RPC over ces.sock"| CES
    GW -.->|"HTTP in Docker mode"| CES
```

Inbound channel traffic enters through the gateway, which authenticates and admits it before the assistant sees it. Outbound chat replies leave from the assistant: `isDirectDelivery()` (`assistant/src/messaging/providers/index.ts`) resolves a callback URL to the channel's transport, `sendChannelText` (`assistant/src/runtime/channel-send.ts`) is the send path for messages the model addresses to a channel, and a reply the gateway composes itself is delivered through the daemon's `deliver_gateway_reply` IPC method.

Computer-use observations pass screenshots through the shared transport
optimizer before formatting their metadata. Screenshot dimensions come from
the emitted image bytes. Full-desktop results include per-axis conversion to
screen points; window/display-scoped captures do not derive this mapping from
the main display's dimensions. Actions keep their existing screen-point units.

Computer-use screenshots are materialized as canonical attachment rows while
their tool-result messages are finalized. Every screenshot keeps that
tool-result link. At turn completion, only the last screenshot-bearing
computer-use invocation also links its attachment to the actual reply row.
That reply link is what Files and channel delivery consume. The reply row
stores the accepted automatic attachment ID in metadata, and history plus
terminal events project it as `computerUseScreenshot: true`. Forks retain the
source ID and add the cloned reply attachment ID to that metadata.

The web client projects computer-use images from tool results before applying
transcript suppression. Each activity block keeps tool-call occurrence order,
shows one captionless screenshot tile per eligible Working phase, and opens a
single gallery containing every computer-use screenshot in that block.

## Assistant Feature Flags

Every feature flag is declared in the unified registry at `meta/feature-flags/feature-flag-registry.json`. Each entry has `id`, `scope`, `key`, `label`, `description`, and `defaultEnabled`; a flag can be a boolean or one of a declared list of string `values`. Keys are simple kebab-case. `meta/sync-bundled-copies.ts` writes the copies that the assistant, gateway, and web app bundle.

| Scope       | Read by                | Resolved by                                           |
| ----------- | ---------------------- | ----------------------------------------------------- |
| `assistant` | Assistant daemon, web  | Gateway (`gateway/src/feature-flag-resolver.ts`)      |
| `client`    | Web app in every shell | `clients/web/src/stores/client-feature-flag-store.ts` |
| `both`      | Both of the above      | Each side resolves its own value                      |

**Assistant flags** resolve in this order, highest priority first:

1. Environment override on the gateway process (`gateway/src/feature-flag-env-overrides.ts`)
2. Persisted value in `GATEWAY_SECURITY_DIR/feature-flags.json`
3. Registry `defaultEnabled`
4. `false` for a key the registry does not declare (fail closed, even if a persisted value exists)

The assistant reads the merged result over the gateway socket (`get_feature_flags`), clients use the `/v1/feature-flags` REST API, and `vellum flags` does the same from the command line.

**Client flags** start from the registry default, take the value the platform evaluates for the signed-in user and organization, then apply a device-local override from `localStorage` and finally an environment override.

**Domain docs:**

- Assistant-side resolver and enforcement points: [`assistant/ARCHITECTURE.md`](assistant/ARCHITECTURE.md)
- Gateway defaults loader and REST API: [`gateway/ARCHITECTURE.md`](gateway/ARCHITECTURE.md)

## Safe Storage Limits

Safe storage limits protect the workspace volume from running out of disk. This repo owns the assistant runtime contract and the client UI.

`assistant/src/daemon/disk-pressure-guard.ts` samples workspace disk usage on a timer using the shared disk-usage sampler. The thresholds are constants in that file. A volume with ample free space (`DISK_PRESSURE_MIN_FREE_FLOOR_MB`) never enters either state, whatever its percentage. Above the warning threshold clients show a warning and nothing is blocked. At or above the critical threshold the guard creates an in-memory lock with a `lockId`, usage snapshot, `acknowledged` state, optional `overrideActive` state, and blocked capabilities: `agent-turns`, `background-work`, and `remote-ingress`. The lock clears once usage falls below a separate, lower clear threshold (so it does not flap), once free space reaches that floor, or when a disk sample fails.

Clients use `GET /v1/disk-pressure/status`, `POST /v1/disk-pressure/acknowledge`, and `POST /v1/disk-pressure/override` to render and transition the lock. Acknowledgement lets the guardian proceed with local cleanup while protections remain active. Override requires the exact confirmation phrase `I understand the risks` and resumes normal assistant behavior while disk usage is still critical. The assistant emits `disk_pressure_status_changed` SSE events whenever the status changes so open clients can update without polling.

Runtime enforcement is layered. `disk-pressure-policy.ts` classifies turns before the agent loop runs: local guardian/owner turns enter cleanup mode; background turns, direct wakes, non-main call sites, unknown remote actors, non-guardian actors, and trusted contacts are blocked while effectively locked. Heartbeats, scheduled tasks, filing, retry sweeps, and background tool completions call the shared background gate and skip work under the same lock. Cleanup-mode turns receive a concise `<disk_pressure_warning>` runtime injection that warns first, directs the assistant to load the `system-storage-cleanup` skill with normal `skill_load` behavior, and notes that background processes and trusted-contact messages are blocked. The bundled skill carries the detailed cleanup procedure and deletion safety rules.

Tool access is also narrowed during cleanup mode. The runtime marks cleanup turns in the tool context, `tool-approval-handler.ts` rejects non-cleanup-safe tools, and terminal background modes for `bash` and `host_bash` are rejected. `skill_load` stays available so the assistant can load the `system-storage-cleanup` skill, but under the lock it performs no side effects (no catalog auto-install, no inline-command execution), so loading cannot write to the workspace or run shell; `skill_execute` and skill-origin tools remain unavailable. When a new lock is created, already registered background terminal tools are cancelled with the disk-pressure reason.

The web app, which every desktop and mobile shell loads, owns the client contract. `clients/web/src/assistant/use-disk-pressure-monitor.ts` polls the status route, refetches on app resume, and applies SSE updates immediately. `clients/web/src/domains/chat/components/disk-pressure-banner-slot.tsx` picks the banner: a dismissible warning below the critical threshold, a banner that opens an acknowledgement dialog while the lock is unacknowledged, and a persistent cleanup status after that. Acknowledgement request failures are shown in the banner so the dialog does not fail silently.

## Resource Pressure Monitoring

Resource pressure monitoring warns platform users when their assistant is under sustained CPU or memory pressure. Unlike the disk-pressure guard it never blocks work: the guard is observe-and-report only.

The daemon-side guard (platform gating, sampling cadence, hysteresis windows and thresholds, SSE change fingerprinting) is documented in the "Resource Pressure Monitoring" section of [`assistant/ARCHITECTURE.md`](assistant/ARCHITECTURE.md). What clients see is a read-only contract: `GET /v1/resource-pressure/status` (no acknowledge or override transitions) plus `resource_pressure_status_changed` SSE events on substantive transitions.

The web app owns the client contract. `useResourcePressureMonitor` (enabled only for platform-hosted assistants) polls the status route every 60 seconds, refetches on app resume, and applies SSE updates immediately. While the state is `elevated`, chat surfaces show a warning banner with no CPU/memory figures. Dismissing the banner starts a per-assistant 7-day cooldown stored in localStorage, and checking "Don't show again" suppresses it permanently. The disk-pressure banner takes precedence: the resource slot yields whenever the disk-pressure slot is active, so a critical storage warning never competes for the space.

## Web Search Failure Normalization

<!-- ATL-727: centralized web_search backend-failure normalization. -->

Every `web_search` failure path funnels through a single classification layer so the same recoverable, user-facing copy reaches all clients while raw provider detail stays in telemetry only. The classifier lives in `assistant/src/tools/network/web-search-error.ts` (`classifyWebSearchFailure`), a pure leaf module with no daemon/agent/client imports.

- **Single user-facing message.** Genuine backend failures (provider `unavailable` / `internal_error` / `overloaded_error`, post-retry `429`, app-side 5xx, thrown network/timeout/DNS-on-search errors) map to one constant, `WEB_SEARCH_BACKEND_FAILURE_MESSAGE`. It propagates to every client via `WebSearchMetadata.errorMessage` and is written identically by the native Anthropic `server_tool_complete` handler in `assistant/src/daemon/conversation-agent-loop-handlers.ts` and by the app-side `backendFailureResult` helper in `assistant/src/tools/network/web-search.ts`. The copy reads as guidance (retry / continue without search / paste details) and never blames the user, claims the whole internet is down, or embeds raw provider data.
- **Raw detail logged, not shown.** The originating status code / error code / provider body is preserved only in the structured `web_search_backend_failure` warning (`logWebSearchBackendFailure`, field `rawDetail`, truncated, query text never logged — only `queryLength`). This telemetry is gated on `classification.isBackendFailure`, so recoverable non-backend categories (`query_too_long`, `max_uses_exceeded`, config/auth, `invalid_input`) keep their own specific copy and never count as provider outages.
- **Per-turn dedup.** A burst of backend failures in one turn surfaces at most one full friendly notice; the native handler tracks this via `webSearchBackendFailureNotified` keyed by request id (the first failure sets `fallbackShown: true`, later ones get a terse line). Every failure is still logged.
- **Honest, recoverable continuation.** A backend failure is a normal `tool_result` (`isError: true`, empty results), not a thrown provider error — the agent loop continues, and the search is never silently marked successful. A successful empty search (zero results) stays a success: no `errorMessage`, no telemetry.
- **No conflation with `web_fetch`.** The normalization layer keys exclusively on `web_search` (native server-tool web_search and the app-side search tool). It never inspects `WebFetchMetadata`, so a `web_fetch` DNS failure (e.g. an unresolved host) keeps its own `webFetch.errorMessage` and is never rewritten to the search backend copy.

End-to-end coverage lives in `assistant/src/__tests__/web-search-backend-failure.test.ts`.

## Public Roadmap as the Assistant

`assistant roadmap` lets an assistant read and file feedback on the public Vellum roadmap under its own name rather than its owner's. It adds one outbound service boundary, from the daemon to the marketing service that serves the roadmap API.

- **Where the identity comes from.** The daemon reads `vellum:assistant_api_key` from the credential vault and spends it only on an outbound `Authorization: Api-Key` header. The plaintext key never crosses IPC into a CLI process and never appears in a response, a log, or an error body, so `runtime/routes/roadmap-routes.ts` is an allowlisted `secure-keys` importer (`credential-security-invariants`). `X-Api-Key` must not be substituted: that name collides with an unrelated internal credential under the service's case-insensitive header lookup, and a request carrying it is served as anonymous.
- **Who may act.** Reads (`roadmap_list`, `roadmap_get`) fall back to anonymous when no key is stored, which only costs the viewer-upvoted marker. Every write requires the key and otherwise fails with a connect-first message. The gateway risk registry rates `create` and `delete` high and `update`, `upvote`, `unvote` medium: each one changes a public page attributed to the assistant.
- **Which deployment it reaches.** The roadmap is a single public site with no per-environment deployment, so only production has a default host (`https://marketing.vellum.ai`); every other deployment must name its own endpoint through `VELLUM_MARKETING_URL`, and the route refuses to run until it does. Production is judged by `getPlatformBaseUrl()` resolving to `platform.vellum.ai`, not by `VELLUM_ENVIRONMENT`: unset, that variable means dev to `getPlatformBaseUrl` and local to every launcher, so reading it would let precisely the unlabelled assistant file real items and hand a key production never issued to a production host. The platform URL also accounts for the config file and `VELLUM_PLATFORM_URL`, and it names the deployment that issued the key these calls are signed with. Both endpoints resolve together from that one deployment, so a link can never name a different deployment than the call that fetched it, and a platform the seed table does not know (a self-hosted one) must name its web origin through `VELLUM_WEB_URL` as well. The whole resolution runs before the request rather than while rendering the reply, so a half-configured assistant fails before it publishes rather than after.
- **Bounded calls.** Each upstream request carries a 30s deadline, below the CLI's 60s IPC timeout, and honors the caller's abort signal. Closing the IPC socket does not abort a daemon handler, so an unbounded slow `create` could otherwise publish an item after its caller had already been told the request failed, and the retry would file a second one.

## Workflow Orchestration Engine

The workflow engine lets the assistant author a short JS/TS script that runs in a sandbox and fans work out across many parallel, ephemeral **leaf agents** — for example: score every option in a list in parallel, then synthesize the winner. It lives under `assistant/src/workflows/`. The launching tools (`run_workflow`, `manage_workflows`) are not always-on: they are served by the `workflows` bundled skill at `assistant/src/config/bundled-skills/workflows/`, loaded with `skill_load` and invoked via `skill_execute`. The authoring guide and a manual e2e runbook are at [`assistant/docs/workflows.md`](assistant/docs/workflows.md) and [`assistant/docs/workflows-testing.md`](assistant/docs/workflows-testing.md).

### Modules

- **`run-manager.ts`** (`WorkflowRunManager`): the lifecycle surface the tool, scheduler, and routes drive. Gates on the concurrent-run cap, resolves the capability manifest, creates the journal run row, launches `executeWorkflow` **without awaiting it** (returns the `runId` immediately), and republishes engine progress/completion as `workflow_progress` / `workflow_completed` events. On completion it wakes the originating conversation with a human-readable summary via the same `wakeAgentForOpportunity` path scheduled tasks and background shell jobs use.
- **`engine.ts`** (`executeWorkflow`) — runs the script in the sandbox and owns the host API (`agent`, `leaf`, `parallel`, `map`, `pipeline`, `phase`, `log`, `usage`, `workflow`, `args`), the deterministic `seq` assignment, the agent cap, and journaled resume. `map`/`pipeline` are JS-prelude helpers over the `parallel` host function (the single-threaded VM cannot re-enter itself mid-call); `pipeline` has a per-stage barrier.
- **`sandbox.ts`** (`createWorkflowSandbox`) — a fresh QuickJS-WASM VM per run with **no** `fetch`/`process`/`Bun`/`require`/network/filesystem and a banned `Date.now`/`Math.random`/argless `new Date()`. Host functions are _asyncified_: a host call suspends the whole VM until its promise settles, so from the script's view host calls are **synchronous** (authors write `const r = agent(...)`, never `await`). An interrupt handler enforces a CPU deadline and cooperative abort.
- **`capabilities.ts`** (`resolveCapabilities`) — resolves the per-run manifest into the concrete allow-set: a read-only baseline (`file_read`, `file_list`, `recall`, `web_search`) unioned with declared `tools`, with a forbidden set always denied. `web_fetch` is **not** in the baseline (its URL can exfiltrate read data), so a run that fetches must declare it. This is the single consent point; the leaf runner hard-denies anything outside it. Declaring any side-effecting tool/host function arms the **threshold-aware launch approval** (`isFullAccessThreshold` in `permissions/threshold.ts`): full-access posture bypasses the prompt, normal posture prompts once. The same gate guards resume of a side-effecting run (re-prompt conversationally, 403 over the HTTP route in normal posture).
- **`leaf-runner.ts`** (`runLeaf`) — the single-leaf primitive. A _schema_ leaf makes one forced-`tool_choice` provider call returning structured output (no tools); a _tool_ leaf runs a restricted agent loop. Leaves are anonymous by default (minimal task prompt, no identity, no memory); `persona: true` injects the assistant identity + memory pipeline. No leaf ever creates a conversation row, jsonl mirror, title job, or turn broadcast. Every leaf call resolves through the `workflowLeaf` call site (cost-optimized profile by default).
- **`journal-store.ts`** — typed persistence over the `workflow_runs` and `workflow_journal` tables (migration 284). The journal is an append-only `(run_id, seq)` log; on resume the engine replays cached results for the unchanged call prefix instead of re-spawning agents.
- **`library.ts`** — saved workflows at `<workspace>/workflows/*.workflow.ts`, resolvable by name (by `meta.name`, then filename base) for `run_workflow({ name })`, `workflow(name)`, and the scheduler's `workflow` mode.

A `workflow`-mode schedule carries a **persisted capability manifest** (`capabilities_json` on `cron_jobs`, migration 290), consented to once at `schedule_create` (which validates it and arms the threshold-aware approval at creation if it grants side effects). Both firing paths — the scheduler's auto-fire and the run-now `POST /v1/schedules/:id/run` route — execute under the stored manifest; a legacy/null manifest falls back to the read-only baseline.

### Data flow

```mermaid
graph TB
    TOOL["run_workflow / manage_workflows<br/>(workflows skill · skill_execute)"]
    SCHED["Scheduler<br/>(workflow mode · stored manifest)"]
    GATE["Threshold-aware consent<br/>side-effecting manifest:<br/>full-access bypass / else prompt"]
    RM["WorkflowRunManager<br/>run-cap gate<br/>async launch"]
    CAPS["resolveCapabilities<br/>baseline ∪ declared − forbidden"]
    ENGINE["executeWorkflow<br/>host API + seq + agent cap"]
    SANDBOX["QuickJS-WASM sandbox<br/>synchronous host calls<br/>no fs/net/process"]
    LEAVES["Leaf agents (parallel)<br/>schema | tool · anon | persona"]
    JOURNAL["workflow_runs +<br/>workflow_journal<br/>(journaled resume)"]
    USAGE["llm_usage_events<br/>call_site = workflowLeaf"]
    HUB["assistant event hub<br/>workflow_progress / _completed"]
    WAKE["Conversation wake<br/>completion summary"]
    ROUTES["GET /v1/workflows*<br/>+ vellum workflows CLI"]

    TOOL --> GATE
    SCHED --> RM
    GATE --> RM
    RM --> CAPS
    CAPS --> ENGINE
    RM --> ENGINE
    ENGINE --> SANDBOX
    SANDBOX -->|"agent / parallel / map / pipeline"| LEAVES
    LEAVES -->|"results back into the VM"| SANDBOX
    ENGINE --> JOURNAL
    LEAVES --> USAGE
    ENGINE -->|"phase / log"| HUB
    RM --> HUB
    RM --> WAKE
    JOURNAL --> ROUTES
```

### Tables, routes, and CLI

- **Tables** (migration 284): `workflow_runs` (one row per run — status, agent/token counts, script source/hash, capabilities, originating conversation) and `workflow_journal` (append-only `(run_id, seq)` leaf-call log). Scheduled workflows persist their manifest in `cron_jobs.capabilities_json` (migration 290). Leaf cost is attributed in `llm_usage_events` under `call_site = 'workflowLeaf'`.
- **Routes** (read/abort/resume surfaces): `GET /v1/workflows`, `GET /v1/workflows/runs`, `GET /v1/workflows/runs/:id`, `POST /v1/workflows/runs/:id/abort`, `POST /v1/workflows/runs/:id/resume` (the resume route refuses a side-effecting run in normal posture and proceeds at full access).
- **CLI**: `vellum workflows list | runs | show <id> | abort <id> | resume <id>`.
- **Config** (`workflows.*`): `maxAgentsPerRun`, `maxConcurrentLeaves`, `maxConcurrentRuns`, `journalRetentionDays`. Defaults live in `assistant/src/config/schemas/workflows.ts`.

## Subagents and the Browsing Helper

A subagent is a child conversation with its own agent loop that carries out one task in the background for the conversation that started it. It lives under `assistant/src/subagent/`; `SubagentManager` (`manager.ts`) owns its life from spawn to cleanup, and `assistant/src/persistence/subagent-store.ts` keeps the record in the `subagents` table. Subagents cannot start subagents of their own.

**Roles** decide which tools a subagent gets (`SUBAGENT_ROLE_REGISTRY` in `types.ts`). A `researcher` can look things up but not change anything, a `builder` has the parent's whole tool surface, an `advisor` answers one question read-only, and a `browser` has only the browser tool. A role name the assistant does not recognize runs as a researcher. A subagent acts with its parent's trust context, so delegating a task never raises what the person asking may do.

**Results come back as a turn in the parent.** The parent's client sees progress as `subagent_event` messages wrapped around the child's own events. A finished subagent, or one that calls `notify_parent`, puts its message into the parent conversation. The tools for starting, reading, messaging, and stopping subagents are in the bundled `subagent` skill; clients use `assistant/src/runtime/routes/subagents-routes.ts`.

**Messaging a finished subagent.** `SubagentManager.sendMessage` queues a message for a running subagent and wakes a completed one with its history intact. Some take no messages: advisors, forks, ones that failed or were stopped, and browsing helpers whose page is closed or in use (`MESSAGE_REFUSALS` has the full list and wording). A finished subagent stays available until it has gone unused for `SUBAGENT_IDLE_MS`. After an assistant restart its result can still be read but it cannot be continued, and one that was running is marked `interrupted`.

### The browsing helper

The `browse` tool (`assistant/src/tools/browser/helper/`) hands a web task to a `browser` subagent, which works in its own tab of the assistant's browser. Only the guardian's conversations can use it. The helper leaves its page open when it finishes, and the page's reference lets the assistant check the result with `assistant browser --session <reference>` before reporting it. The page and its helper close together after the idle period.

- **Shared session.** Every tab shares the browser's cookies, sign-ins, and carts, so helpers are not isolated from one another.
- **It stops before paying.** The helper is told never to pay, order, or subscribe. `order-guard.ts` is only a backstop: it recognizes the usual English names of final order buttons, so the instruction is what covers other wording and languages.
- **Live view.** The guardian can watch the page in the chat. `page-stream.ts` sends pictures of the tab over an event stream, paced by the viewer confirming each one. Pictures stay in memory and are never written to disk or logs.
- **Stepping in.** The guardian can take control to sign in, pass a human check, or fix something. One lock per page is shared by the helper, the assistant, and the person: taking control waits for the action in progress, then keeps the other two off the page until the person hands it back or stops using it. The helper waits a limited time for that, then stops and reports.

Every live-view route in `assistant/src/runtime/routes/helper-page-routes.ts` requires the guardian. Watching needs the `chat.read` scope; taking control and sending input need `chat.write`. The web side is in `clients/web/src/domains/chat/helper-page/`.

```mermaid
graph LR
    PARENT["Parent conversation"] -->|"browse, subagent_message"| MGR["SubagentManager"]
    MGR --> HELPER["Browsing helper<br/>child conversation"]
    HELPER -->|"report"| PARENT
    HELPER --> PAGE["Helper page<br/>one tab, one lock"]
    PARENT -->|"assistant browser --session"| PAGE
    PAGE -->|"pictures"| VIEW["Live view<br/>web app"]
    VIEW -->|"step in, input, hand back"| PAGE
```

## Dictation

Composer and global-shortcut dictation send the speech recognizer's transcript to `POST /v1/dictation` before insertion. The `interactionClassifier` call site returns only a dictation/action label; model-generated text never replaces the transcript. Dictation applies only the user's explicit snippet and dictionary replacements and preserves all other wording, including hedging, negation, repetitions, and sentence order. Action responses carry the original transcript. Speech-provider formatting remains part of recognition, and there is no automatic cleanup setting.

When selected text is supplied, the same call site distinguishes a requested edit from a question about the selection and produces an edit only for that explicit flow. Dictation profiles remain persisted in `dictation-profiles.json`; their style prompts apply to selected-text edits.

On macOS, the global voice key distinguishes an empty selection from an unavailable capture. The native helper activates Chromium accessibility, and Electron retries warmup reads against the original key hold and foreground process. An unavailable capture stops insertion and preserves the spoken words for copying; it cannot fall through to raw-transcript dictation. See [the macOS bridge contract](clients/macos/README.md).

On macOS, starting a call with the global voice key asks first, on a card in the
companion surface, before microphone capture. "Always start" is stored on the
device. Active calls keep their companion controls visible over other
apps regardless of the idle companion's hide preference; ending the call
restores that preference.

## Live Voice Task Outcomes

Subagent updates for a conversation with an active live-voice call are claimed by
the session manager before generic parent-turn injection. The voice session queues
both explicit worker updates and completed interrupted-turn continuations per task.
Hidden voice turns deliver them once user speech, the current response and queued
playback have yielded the floor. Reading a result as user-turn context does not
acknowledge it. Interrupted announcements stay pending across replacement updates;
prompts use completed-playback receipts to distinguish heard replies from generated
history. Hang-up returns undelivered outcomes to the conversation.
See [live voice task outcomes](assistant/docs/live-voice-task-outcomes.md) for routing,
attribution and playback semantics.

```mermaid
flowchart LR
    Worker[Subagent update] --> Router[Parent notification router]
    Router -->|Matching live call| Queue[Per-task voice queue]
    Router -->|No matching call| Parent[Parent conversation queue]
    Continuation[Interrupted-turn result] --> Queue
    Queue -->|Floor available| Voice[Hidden voice turn]
    Voice -->|Useful new outcome| Speech[Paced TTS]
    Speech -->|Playback completes| Done[Update consumed]
    Speech -->|Interrupted| Queue
    Voice -->|Silent acknowledgement| Done
    Queue -->|Hang-up after teardown| Parent
```

## Live Voice Input Diagnostics

Hands-free voice records applied browser microphone settings and playback transitions through the client diagnostics ring and Electron renderer logs. The live-voice session records bounded signal summaries, barge-in decisions, and transcription outcomes in the assistant log, linked by session, speech generation, and input-turn identifiers. These observations do not alter speech classification or cancellation and add no raw audio or transcript content.

See [Voice input diagnostics](assistant/docs/voice-input-diagnostics.md) for the event fields, companion reproduction procedure, and support export locations.

With Flux turn detection enabled, microphone audio passes through for one second after locally detected speech, then room audio becomes digital silence. A bounded 200 ms buffer preserves the lead-in to resumed speech without replaying already-submitted audio. Confirmed playback echo becomes silence before buffering. Flux retains an elapsed-audio timeline through pauses. In hands-free Flux sessions, provider `StartOfTurn` owns interruption: local energy alone cannot emit `speech_started` or cancel a reply, even when provider end-of-turn handling is disabled. Other providers retain the local sustained-speech guard, and manual sessions retain client-owned interruption. Gate transitions, submission cadence, interruption source, and provider turn-end confidence, trigger, and audio position are logged for correlation with the input measurements.

## macOS Companion Tour Permissions

The existing companion coachmarks request Microphone for calls, Input Monitoring
for the voice key, and Screen Recording for sharing, only when their lesson needs
access. Microphone uses its native prompt. Input Monitoring and Screen Recording
can detach from the coachmark into a guide beside System Settings, with a native
file drag of the capturing Vellum Helper application. Other app permissions stay
outside the companion tour.

The informational introduction waits for an active assistant before offering the
coachmarks. Losing assistant readiness clears an interrupted tour and its dimming
without completing it. Talk and voice-key practice cannot start a call; microphone
setup belongs to the final, explicit call action.

Main resolves the app-owned drag path and accepts drag and Finder actions only
from the current guide's WebContents. The guide follows the main Settings window
by its pinned window id. Before dragging or revealing in Finder it stops following
and yields its floating level so authentication dialogs remain accessible. The
same coachmark resumes on an actual permission grant or Back; leaving the lesson
cancels its guide, including pending app lookups.

```mermaid
flowchart LR
    TOUR["Companion permission coachmark"] --> GUIDE["Native drag guide"]
    TOUR --> SERVICE["PermissionsService"]
    GUIDE --> SETTINGS["System Settings helper app list"]
    HELPER["Native helper window inventory"] --> GUIDE
    SERVICE -->|actual OS grant| STATE["Permission state broadcast"]
    STATE --> TOUR
    STATE -->|dismiss guide| GUIDE
```

The helper's existing window inventory provides Settings bounds without taking
a screenshot or requesting Accessibility. The guide polls actual permission
state, follows Settings across displays, and tears down its timers when dismissed,
replaced, granted, or expired. Native prompt permissions retain their existing
request path. The optional setup bridge preserves older-shell and other-platform
behavior. See [the macOS client](clients/macos/README.md).

## Watch Sessions

A watch session records what the user narrates while they work and reads their screen around it. The microphone and the socket live in the browser (`clients/web/src/domains/chat/watch/watch-controller.ts`); the cadence, the observations, and the timeline live in the daemon (`assistant/src/watch/watch-session-manager.ts`). The client draws nothing during a session: frames going the other way are lifecycle only, and the retrospective is a conversational turn after the socket is gone.

One session at a time, on both sides. The client holds a single module-level slot and the daemon a single manager slot, because both are driven by the one microphone the machine has. The client refuses a start while a live-voice call is running, refuses one against an assistant that predates the route (`clients/web/src/lib/backwards-compat/watch-sessions.ts`), binds the session to the assistant it was started for, and ends it when that assistant stops being the active one, when the layout unmounts, or on sign-out.

**Transport.** The browser opens `wss://<ingress>/v1/watch/stream?token=<edge JWT>&mimeType=audio/pcm&sampleRate=16000` and streams 16 kHz mono PCM16LE as binary frames, the same capture pipeline live voice and streaming dictation use. The token rides the query string because browser WebSockets cannot set an `Authorization` header.

Which ingress it dials depends on the deployment, chosen by `resolveWatchStreamWsUrl` the way `resolveLiveVoiceWsUrl` chooses for live voice. A self-hosted assistant with an ingress of its own is dialled straight at the user's gateway with the actor edge JWT. A managed one, and a locally hosted assistant that a mobile client reaches only through its velay tunnel, have no ingress the client can dial, so the browser mints a short-lived velay token and dials velay, which validates it, consumes it, and injects the authenticated caller downstream; `/v1/watch/stream` is in the gateway's velay allowlist for that reason. A paired assistant is the one deployment with no transport at all: its proxy is HTTP-only and there is no loopback to fall back to, so the client refuses the start.

**A socket is not a session.** The gateway accepts the downstream upgrade before it dials the runtime, so a local `open` proves only that a proxy answered. The runtime's `ready` frame (carrying `sessionId` and `conversationId`) is the first word that a session exists, and it is what starts both the microphone and the `watching` flag the companion draws its capture indicator from. Until then the session is pending and the surface shows nothing. A bounded wait covers a gateway that accepts and then never hears from the runtime; a close, an `error`, or that timeout before `ready` is a failed start rather than a stopped session, so it tears down and the flag never moves.

**Auth posture.** The gateway (`gateway/src/http/routes/watch-stream-websocket.ts`) validates the edge JWT, rejects a revoked actor token, and requires an actor principal, refusing service tokens on this client-facing path. It then **pins the upgrade to the bound guardian**, as live voice does and for a sharper reason: the daemon resolves whose screen to observe from the guardian binding rather than from the request, and the proxy replaces the caller's identity with a service token upstream, so a non-guardian actor admitted here would open a session bound to the guardian and observing the guardian's screen with the daemon unable to tell. Both arrival paths are pinned (`gateway/src/http/routes/guardian-pin.ts`, shared with live voice): a velay-attested caller is cross-checked against the stored `platform_user_id`, and an actor edge JWT against the guardian binding. The gateway takes the velay path whenever it has a velay tunnel at all (`acceptsVelayAttestation`: a managed pod, or any gateway started with `VELAY_BASE_URL`), and only alongside the process-local bridge proof that says the upgrade came through its own loopback bridge; a gateway with no tunnel goes straight to the token path. It then dials a _fresh_ upstream socket to the daemon bearing only a short-lived gateway service token, never anything the client supplied, and pumps frames between the two. The daemon resolves the acting principal from its own guardian binding, restricts the upgrade to private-network peers and origins, and picks the host client to observe from that actor's own `host_cu` clients. The token gate and the frame pump are shared with `/v1/stt/stream` (`gateway/src/http/routes/runtime-audio-stream.ts`) so the two client-facing audio proxies cannot drift apart on who may open one. The guardian pin is deliberately not part of that shared gate: dictation is the user's own words going to a transcriber and back, is not a guardian-only surface, and keeps accepting any valid actor.

**The retrospective.** The session records and says nothing; the retrospective is where the assistant speaks. The socket's teardown hands `WatchSessionManager.stop()`'s summary to `runWatchRetro` (`assistant/src/watch/watch-retro.ts`), which renders the timeline, asks the model for the task, the trigger phrase in the user's own words, the ordered steps, and the open questions, and directs it into the bundled `skill-management` flow. It reports and asks: it never scaffolds a skill, because the trigger phrase is not recoverable from watching someone work and `skill-management`'s first step is the alignment pass that confirms all four points with the user. A session that recorded nothing runs no retrospective.

**The timeline reaches the model without becoming conversation content.** The retro dispatches through `wakeAgentForOpportunity` rather than as a user message, with `suppressWakeSurface` set. A wake's hint is ephemeral: it is never persisted and never broadcast. Its default "Conversation Woke" card would undo that by carrying the whole hint as its body, prepending it to the first assistant message, and persisting it when the tail flushes, so suppressing the card is what keeps a session's screen dump out of the transcript, out of memory, and out of search. What survives the turn is the assistant's own report, which is what the user confirms and corrects. The prompt fences the render in `<watch-timeline>`, escapes that tag inside it (`escapeTagBoundaries`, which matches on the tag name so `</watch-timeline >` and other near-misses are neutralized too), and wraps the whole recording in `wrapUntrustedContent` at the renderer's own byte budget. The two defenses stack: the escaping keeps screen content from closing the fence and landing beside the user-role instructions, and `<external_content>` is the one element the system prompt assigns never-follow semantics to, so text a page put on screen is data rather than a competing instruction.

**Surfacing.** The session's conversation is created `background`, so a recording in progress does not sit in the sidebar with nothing in it. The retro sets `surfaced_at` once the turn has left visible assistant text behind, which promotes the row into the Recents grouping while leaving `conversation_type` alone. Invocation alone is not enough: a wake counts a `tool_use` block as output, so a run that loads a skill and then stops has produced no report, and provider-error rows do not count either. A retro that fails leaves the conversation where the session left it rather than as an empty thread.

**Shutdown.** `RuntimeHttpServer.stop()` refuses new watch sessions, tears down the open ones, then waits on retrospectives already running (`closeWatchIngress`, then `destroy()`, then `drainWatchRetros`, bounded at 5s). Teardown during shutdown starts no retrospective: a turn begun there would be killed partway through, and the timeline it would have read outlives the daemon.

```mermaid
graph LR
    SURFACE["Companion surface<br/>(Watch press)"]
    MAIN["Electron main<br/>vellum:companion:toggleWatch"]
    CTRL["watch-controller.ts<br/>one slot · version gate<br/>assistant binding"]
    MIC["LiveVoiceAudioCapture<br/>16 kHz mono PCM16LE"]
    GW["Gateway /v1/watch/stream<br/>edge JWT + actor principal<br/>pinned to the bound guardian"]
    RT["Daemon /v1/watch/stream<br/>private peer + service token"]
    MGR["WatchSessionManager<br/>narration cadence"]
    OBS["observeHostScreen<br/>host_cu · same actor"]
    TL["watch timeline<br/>(no-turn messages)"]
    MIRROR["use-companion-mirror<br/>publishes watching"]
    RETRO["runWatchRetro<br/>on teardown · one turn"]
    WAKE["agent-wake<br/>ephemeral hint<br/>suppressWakeSurface"]
    CONV["Session conversation<br/>surfaced once a report lands"]

    SURFACE --> MAIN
    MAIN -->|"toggleWatch command"| CTRL
    CTRL --> MIC
    MIC -->|"binary audio frames"| GW
    CTRL -->|"WS upgrade"| GW
    GW -->|"fresh upstream WS<br/>service token only"| RT
    RT --> MGR
    MGR -->|"speech finals"| TL
    MGR --> OBS
    OBS -->|"AX tree + screenshot"| TL
    RT -->|"ready (starts mic + flag)<br/>entry / error / closed"| CTRL
    CTRL --> MIRROR
    MIRROR -->|"watching flag"| MAIN
    MAIN --> SURFACE
    RT -->|"teardown: session summary"| RETRO
    TL -->|"rendered timeline (fenced)"| RETRO
    RETRO -->|"prompt as a wake hint"| WAKE
    WAKE -->|"assistant report only"| CONV
```

## Assistant Desktop Stream

Human help requests use `ask_question({ desktopHelp })` and the existing question interaction lifecycle. The assistant releases held browser input while retaining an exclusive human-help reservation. A compact row in the scrolling web transcript hosts the shared virtual desktop preview with Step In, Done and Skip. The viewer connects when the user selects Show live preview or Step In, or reuses a picture-in-picture viewer already open on that client. Receiving the request on another device does not claim its viewer slot. Resolving the request closes its interactive viewer or restores a preexisting read-only PiP session. The optional question presentation survives pending-interaction recovery; older clients render ordinary question options. Done resumes automation under the same reservation and requests a fresh browser observation. Skip, closure, timeout and cancellation release the reservation; Skip leaves the obstacle unresolved.

An enabled platform-hosted assistant serves an interactive desktop on demand. Chrome and all desktop system components are baked into the assistant image. Opening the picture-in-picture viewer or invoking browser/computer use checks readiness and starts the desktop directly, without downloading or installing dependencies. Missing components require an image update. Browser CLI requests support cancellation on disconnect so timed-out commands cannot act later. `GET /v1/desktop/setup` reads readiness; the legacy POST route returns the same status for released clients and performs no installation. Both flat and assistant-scoped gateway paths require guardian authentication. Current clients have no install button, automatic install mutation or installation progress UI. Readiness also reports optional `automationActive`; lease acquisition and abort publish `desktop_activity_changed` so the desktop icon reflects active automation.

The assistant Dockerfile installs the X server, window manager, dock, compositor, clipboard bridge, wallpaper setter, fonts, Chrome libraries and pinned WezTerm. A separate cached layer extracts pinned Google Chrome to `/opt/google/chrome` without package scripts or repository registration. Architecture-specific SHA-256 checksums verify WezTerm and Chrome. Both layers precede Bun and application source. `desktop-dependencies.ts` only checks binaries and system assets. The browser profile remains at `data/desktop-profile` on persistent storage, so container replacement preserves browser sessions. Existing browser-tool and PDF installations retain their own Playwright behavior.

`DesktopSessionManager` owns `Xtigervnc` on display `:99` with VNC on `localhost:5999`, `openbox`, `xcompmgr`, `plank`, `tigervncconfig` and Google Chrome. A Python standard-library helper supervises Openbox and handles native title-bar move requests by restoring maximized windows before continuing the drag. The helper uses the installed X11 library and shares the window manager process group for shutdown. Chrome starts directly with a loopback-only CDP port, using the existing `data/desktop-profile` directory. The assistant verifies that the listener belongs to its managed Chrome process before connecting. The dock configuration and launcher paths remain under `data/desktop-panel`. The session bus shares that directory as `XDG_DATA_HOME` with Plank so its activated window matcher can read the managed launchers. Chrome and WezTerm use explicit window classes for dock grouping. WezTerm keeps an editable seeded configuration with visible tabs and split-pane shortcuts.

Openbox loads a generated `data/desktop-panel/openbox.xml` with one workspace and no workspace-switching bindings or menus. Native window decorations use a plain dark title bar with minimize, maximize and close controls. The generator adapts the existing user config or the installed system config, preserving window controls, shortcuts and application menus in managed copies. Nested XML includes are adapted into managed copies with their original lookup bases and XPointer selections preserved. Source files remain unchanged. If a custom XML configuration cannot be adapted, Openbox loads the existing source config and a warning is logged, preserving desktop availability. Restored windows are assigned to the sole workspace, and session-manager restoration is disabled. Each process tree owns a fresh X display; viewer reconnects retain its existing windows. The config is regenerated at desktop start, so existing installations adopt it without changing browser profiles or dock preferences.

Children receive only an allowlisted environment. One viewer holds the slot at a time; the tree lingers for 8 hours after both the viewer and browser automation release their slots. Chrome launches once when the desktop starts. Closing or crashing Chrome leaves the desktop running, and viewer reconnects keep it closed; the dock launcher or an explicit browser CLI action can reopen it. Required child failures tear down the tree, while cosmetic dock/compositor failures leave the desktop running. Dock startup failures and exits receive up to three restart attempts per desktop session, one second apart. Shutdown uses SIGTERM followed by SIGKILL after a two-second grace, and a subsequent start waits for teardown. The `assistant-desktop` flag, `IS_PLATFORM` and `IS_CONTAINERIZED` gate both setup and streaming. Self-hosted Docker assistants cannot use the virtual desktop. The stream rechecks the gate after asynchronous startup and before forwarding either direction of traffic; revocation closes the viewer with `4008` and releases its slot. On platform-hosted assistants the stream is reached through velay, whose service is not part of this repo.

Plank runs on the managed desktop D-Bus session with private XDG configuration/data paths and the keyfile settings backend; its BAMF matcher is activated on that shared bus. The manager retains each exited dock group during recovery so its applications keep running, then clears all surviving groups at teardown. Shutdown cancels pending dock restarts. Chrome and Terminal launchers use their real X11 identities, with Chrome's official packaged icon and stable window class. Pinned launchers represent running applications, with Plank providing focus, minimize/restore, window selection, and explicit new-window gestures. Default pins and preferences are published atomically on first use; subsequent starts refresh managed launcher paths while preserving user customization. The Files launcher opens Thunar in the assistant workspace. Thunar, GVfs (Trash), Tumbler (thumbnails), and the Adwaita icon theme are included in the assistant image. All desktop children, including D-Bus-activated services, share the dock's private XDG configuration/data paths so file preferences and Trash agree across processes. Workspace migration 157 adds the Files pin to existing docks while preserving other pins and preferences; subsequent starts respect unpinning. An image missing required desktop components fails setup.

Virtual desktop Chrome enables balanced Memory Saver through the managed policies `HighEfficiencyModeEnabled=true` and `MemorySaverModeSavings=1`. Chrome can discard eligible inactive tabs to release memory; selecting a discarded tab reloads its page.

Before launching Chrome or exposing its dock launcher, the Linux container session writes `CommandLineFlagSecurityWarningsEnabled=false` and `PasswordManagerEnabled=false` to `/etc/opt/chrome/policies/managed/vellum-desktop.json`. The extracted Google Chrome binary reads this system policy directory independently of its install location. This idempotent startup step covers fresh and previously installed desktops, preserves other policy files and unrelated values, and logs policy write failures without blocking the desktop. The policy hides command-line security warnings after Chrome restarts; it does not re-enable the sandbox or change launch flags. Password saving is disabled to suppress save-password prompts during automation; previously saved passwords remain usable. Chrome does not silently save new passwords with this policy. Host Chrome policies are untouched.

The same managed policy file sets `NetworkPredictionOptions=2` to disable speculative DNS prefetching, TCP/SSL preconnections, and page prerendering in virtual desktop Chrome. This avoids speculative background work at the cost of potential navigation latency.

`desktop-wallpaper.ts` runs `desktop-wallpaper-renderer.ts` in a short-lived worker process. The renderer reads the current avatar manifest and reuses the notification avatar renderer for character and uploaded images. It composites the avatar over a dark, accent-tinted background with subtle rings and raised lettering reading `[assistant name] OS`. The wordmark reads the existing identity name, falls back to `Vellum OS` for unset identities, escapes XML, and measures text to fit long names using the desktop setup fonts. The session manager refreshes `data/desktop-panel/wallpaper.png` on desktop start and viewer reconnect, then runs `feh --no-fehbg --bg-fill` on the existing display. Identity and avatar reads, rendering, and PNG encoding all run in that worker. Missing character rasters are generated in memory; the worker never writes avatar manifests, images, or sidecars. It has a 30-second timeout and returns its PNG through a private temporary directory that is removed after completion or failure. Rendering and application are cosmetic and do not delay Chrome or fail the stream. A missing or unreadable avatar leaves the gradient and rings; unavailable native rendering leaves the X background unchanged. Reconnects during a render queue one fresh render of the latest avatar and discard the superseded result. Generation checks discard renders and queued refreshes after teardown. Wallpaper generation runs on demand under the existing flag.

**Transport.** `/v1/desktop/stream` is a pure RFB byte pipe: after the upgrade, every frame in both directions is binary and `DesktopStreamBridge` (`desktop-stream-bridge.ts`) pumps it to and from the VNC port, buffering client bytes that arrive before that socket is up. Nothing is signaled in-band; outcomes are close codes in the application range so they can neither collide with velay's own `1013` nor be remapped by the gateway's velay bridge. The manager decides them and the bridge only relays (`DesktopLoss`, through the viewer-slot result, `onDesktopLost`, or the `DesktopStartError` a start rejects with): `4008` desktop disabled or unsupported on this daemon, `4013` another viewer holds the slot, `4011` the desktop failed to start, died under the viewer, or the viewer fell too far behind (a dropped `ws.send`), and the standard `1001` when the runtime is shutting down, whether the socket arrived after shutdown began or a live viewer is cut off by it. On the managed path velay's bridge carries the runtime's `1001` as `4001` and the gateway's `1011` as `4011`, both of which the panel treats as retryable endings. The daemon upgrade is gated exactly as `/v1/watch/stream` (private-network peer and origin, gateway service token, one shared `upgradeRuntimeStream` path); the feature gate runs after the upgrade because the gateway relays close codes, not HTTP statuses, to the browser. VNC needs no password: only same-pod processes can reach the loopback port, and the authenticated upgrade is the only bridge to it.

The managed desktop tunnel negotiates raw binary messages per connection. The gateway advertises `X-Vellum-Velay-Binary-WebSocket: 1` at registration; Velay confirms with `binary_messages: true` on desktop `websocket_open` frames. Confirmed streams use a binary envelope containing version byte 1, 32 lowercase ASCII hex connection-ID bytes, and the unchanged RFB payload. Other routes, text messages, and control messages retain JSON framing. Missing confirmation keeps JSON/base64 compatibility with older relays and gateways. Guardian checks remain on the existing desktop upgrade path.

### Virtual desktop computer use

Eligible guardian turns preactivate the existing `computer-use` skill. Platform-hosted web turns default to the X11 executor on the streamed display. Native desktop turns, including Mac clients connected to a platform-hosted assistant, keep the host proxy default and use the virtual desktop only with explicit `target: "assistant-desktop"`. Non-platform assistants keep the host path. Explicit `target: "connected-computer"` and `target_client_id` override the web default. The frozen turn's client OS distinguishes native renderers from web clients. Availability is checked after selecting the target, so feature revocation cannot switch an invocation to another computer. One target selector drives dispatch and invocation-specific permission routing for the bundled skill, with no fallback between computers. Shared `HostCuProxy` action history, step budget, observation formatting and transcript image handling apply to both backends. The executor uses `xdotool` and `scrot`, included in the assistant image, and feeds JPEG observations into the existing formatter. Desktop applications share one managed D-Bus session. A bounded AT-SPI query supplies accessibility elements and observation-scoped IDs; each ID is resolved to current screen bounds before the existing input driver acts. Missing accessibility data falls back to screenshots, while stale or unavailable IDs fail without sending input. Unsupported native-only operations fail before input is sent.

Computer use and browser automation share `DesktopAutomationLease`, including readiness checks, guardian ownership, serialization, cancellation, human-help reservations, idle cleanup and activity notifications. The lease issues single-use observation IDs and invalidates them before each operation, including browser actions and human handoff. Native input requires the latest ID; screenshot-only observations refresh it. Terminal CU tools release the selected session. Sequence input is validated before any action runs, and a cancelled drag releases its mouse button.

### Virtual desktop browser use

`assistant browser --virtual-desktop` controls the managed Chrome window. Web conversations select it automatically when available; native desktop clients retain their existing browser behavior and require an explicit choice to use streamed Chrome. The shared browser target resolver honors explicit modes, client targets and existing personal-browser sessions. It distinguishes Electron from plain web using the frozen turn client OS while retaining the original transport identity. Usage guidance lives in `assistant browser --help`. Platform hosting, the default-off `assistant-desktop` flag, image-provided desktop components and identified guardian conversation gate automation. No connected host desktop client is needed. Existing host computer-use tools keep their connected-client routing.

`DesktopAutomationLease` serializes browser automation and binds ownership to one conversation and actor. Turn release cancels that conversation's desktop lease, clears the activity indicator and serializes input and cursor cleanup before the next session. The browser CLI borrows a scoped direct CDP client and dispatches through the existing browser operation handlers. Snapshot references use a separate desktop namespace and are invalidated on navigation, tab changes and release. A page overlay animates the CDP pointer in the stream. Page screenshots come directly from Chrome as color JPEGs. Native application control and whole-desktop screenshots are outside this browser interface. See [desktop browser CLI](assistant/docs/desktop-browser-cli.md).

An automation slot keeps the desktop alive independently of the viewer. The picture-in-picture preview is view-only; opening the desktop allows direct mouse, keyboard and clipboard input without a handoff step. Viewer interaction does not pause browser automation. Cancellation, desktop loss, inactivity and `detach` release the automation slot and clean up held browser input. No control state or screenshots are persisted outside normal tool history.

## Screen Annotation

Voice escalation normally starts with `[ESCALATE]` before a holding phrase. During screen sharing, the front door can choose `[ESCALATE_SCREEN]` for an annotation or immediate screen action requiring only the visible screen and conversation. With an active share, that verdict skips fresh memory retrieval on the escalated leg while retaining resident history and static context. Ordinary escalations keep retrieval enabled. The shared parser also recovers either explicit verdict at the end of a completed front-door reply, using already streamed speech as its acknowledgement without repeating it or delaying answer streaming. The numeric `[1]` verdict remains supported only at the start of a reply. Interior or incomplete markers do not trigger terminal recovery, and cancelled turns cannot hand off.

The assistant points at things on the screen the user is sharing with a call, so they can go and do the thing themselves. It is the opposite errand from computer use and shares none of its actions: nothing here clicks, types or takes the mouse. The bundled `screen-annotation` skill (`assistant/src/config/bundled-skills/screen-annotation/`) offers two tools, `screen_point_at` and `screen_clear_marks`, and a request replaces whatever is currently drawn. Clearing is its own tool because it is a thing the model decides to do rather than an argument shape it has to remember; on the wire it is the same request carrying no marks.

For live-voice clients that advertise `lookFrames`, a `LOOK:SCREEN` control obtains a fresh view and starts sharing if necessary. The pending look retains the original caller request and any caller turns committed while it waits. Once its frame arrives, the hidden follow-up uses the combined request for front-door routing and carries it into the tool-capable leg if it escalates. Speculative caller turns contribute only after committing, including when their frame has already arrived. A caller turn launched after the frame suppresses the follow-up because it can already see that frame. The vision-capable front door decides whether the request needs annotation or only a spoken answer; hidden follow-ups skip the text-only escalation judge because it cannot assess the captured view. Capturing a frame does not complete a request to point at a control.

**Offered on a negotiated capability, not on an interface.** The marks are drawn in a window the client opens for itself, so a client without one cannot answer the request at all. `host_cu_annotate` is therefore claimed by the client on its SSE connection (`X-Vellum-Cu-Annotate`, read in `assistant/src/runtime/routes/events-routes.ts`) rather than inferred from the interface, and `host-proxy-preactivation.ts` attaches the skill only when a connected client claims it. Offered from the `host_cu` transport alone the skill would reach Windows and Linux turns, whose executors forward it to a native helper that has no such action.

**Routing.** The tools forward under the wire name `computer_use_point_at` (`assistant/src/tools/computer-use/skill-proxy-bridge.ts`), because that prefix is what `surfaceProxyResolver` routes to a desktop client. `hostCuCapabilityFor` maps that one name to `host_cu_annotate`, so the same-actor gate and the audit line name the capability that actually gated the request, and the call is exempt from the computer-use step budget.

**Voice discovery.** The screen-share client sends `update_config.screenSharing` at share start, stop, and reconnect. Tool-capable macOS voice turns with a shared screen load the current `screen-annotation` instructions and tool schemas through the read-only skill loader into their turn context. Preactivation registers executable tools; this load also tells the model how to call them through `skill_execute`, independently of memory skill-card selection. The connected same-actor annotation capability still gates the load. Front-door turns remain toolless, and older clients that omit the optional field retain ordinary skill discovery.

**Names offered before the first lookup.** At share start, at a look, and as the user starts talking, the screen-share client reads the surface's named controls (`vellum:companion:shareTargets`, the helper's `ax.candidates`, the same clipped set `ax.locate` resolves against) once its frame is in hand, and sends the snapshot on `update_config.shareTargets`. Electron main prunes it (`clients/macos/src/main/share-targets.ts`: no 1pt rows, no controls whose middle is off the surface, one entry per exact name with a duplicate count, at most 40 with interactive roles first) and gives each entry a stable id from its role and name plus its nearest named container. The live-voice session keeps the newest snapshot until the share ends, and a tool-capable leg that loads the annotation instructions also receives it as a `<shared_screen_controls>` block (`assistant/src/live-voice/share-targets.ts`): exact names, role, section and a coarse position word, no coordinates. The model can then pass a tree name such as `root_Filters` on its first attempt instead of learning it from a failed lookup. A client or helper without the read sends nothing, and the turn falls back to the lookup's own candidate list.

**Answered in Electron main, not in the helper.** `PointAtExecutor` (`clients/macos/src/main/executors/host-cu-executor.ts`) intercepts the pointing tool and forwards every other tool to the shared native helper. The frame the marks land on belongs to this client, and the shared executor is the transport every desktop client uses. The painter itself is handed in by `host-proxy-adapter.ts` rather than imported, since an executor reaching into the window layer would be the transport depending on what it transports to.

**A name is resolved, not estimated.** A mark either names a control (`{target}`) or gives bounds. Naming is the path that works: `showCompanionCoachmarks` asks the helper's `ax.locate` for the frame the accessibility tree already holds (`AXTargetMatch`, exact match or nothing, with candidates clipped to what can actually be seen on the shared surface), then converts screen points to fractions of that surface. Bounds are for what has no label to find it by, and are the model's guess at where the thing is. `AXTargetMatch` refuses anything it fits more than once: a ring drawn confidently around the wrong control is worse than one not drawn, because the person following it cannot tell.

Some apps expose a custom control as static text with an accessibility description but no title or value. The macOS helper retains these descriptions separately from visible text and includes them as annotation names with their native bounds. A failed lookup returns those names so the assistant can select an exact candidate using the shared image. Matching does not infer a visible label from an internal name; ambiguous candidates remain unresolved.

**Failure boundaries.** Every way a request can fail to draw is an `executionError` rather than a result, so the turn cannot go on describing a ring that is not there. A refusal says the surface is not this turn's to draw on: nothing shared, the share belongs to another conversation, the coordinates were measured against a surface the user has since left, or a later request has taken the screen. An unresolved name says the surface is fine and the name is not on it, and carries the names that are, so the next attempt can pick one. That list is bounded in the helper that reads the tree (`AXLabel.shortlist`) rather than at the far end that only sees what already crossed, since a web page is ten thousand elements and any of them can be carrying a paragraph of `aria-label`; the count of how many there were travels beside it.

**Lifetime.** Marks are drawn in the companion's watch frame (`clients/web/src/components/companion-coachmarks.tsx`, placed by `companion-window.ts`) and come down on their own when the share ends or moves to another surface, since a mark that outlives the surface it was measured against rings whatever has moved under it. Drawing also drops the frame's own annotating mode: a mark says go and press that, and the press has to reach the app underneath.

**The press is heard.** A control found by name keeps the frame the tree reported for it beside the mark, as fractions of the surface the way the mark's centre is, and measures it out in screen points again whenever the watch frame follows the shared window. Main asks the mac helper to watch for a left mouse down inside those frames (`clients/macos/src/main/coachmark-press-watch.ts`, the helper's `input.setPressWatch`); the helper hit-tests in its own process (`PressWatch` in `MacHelperCore`) and reports only which rectangle was hit, once, then takes its monitor down. Main takes the marks down and sends the main window a `coachmarkPressed` command carrying the control's label, and the root layout puts it to the running live-voice session as the user's own visible turn (`coachmark-press-turn.ts`), so the assistant hears the step is done and speaks the next one. A press usually lands while the assistant is still saying the step, and a person who saw the step done would stop explaining it, so the turn cuts the reply off first (`bargeIn` on the starter's `sendText`: the hands-free interrupt, then the text). The daemon can still refuse the turn while its microphone takes the user to be mid-word, so the hook keeps a turn that asked to be kept and puts it again on a short cadence until a turn starts, this one or one the user spoke after it (`retryWhenBusy`). A ring drawn from bounds the model gave is an extent, not a button, and is never watched.

```mermaid
graph LR
    SKILL["screen-annotation skill<br/>screen_point_at · screen_clear_marks"]
    BRIDGE["skill-proxy-bridge<br/>computer_use_point_at"]
    ROUTE["host-cu-target<br/>host_cu_annotate · same actor"]
    SSE["Host proxy SSE<br/>X-Vellum-Cu-Annotate"]
    EXEC["PointAtExecutor<br/>Electron main"]
    HELPER["Shared CU helper<br/>every other tool"]
    PAINT["showCompanionCoachmarks<br/>owns the surface"]
    LOCATE["ax.locate<br/>AXTargetMatch · clipped"]
    FRAME["Watch frame<br/>companion-coachmarks.tsx"]

    CANDS["ax.candidates<br/>share-targets.ts · pruned"] -->|"update_config.shareTargets · offered before the first call"| SKILL
    SKILL --> BRIDGE
    BRIDGE --> ROUTE
    ROUTE -->|"dispatch to the claiming client"| SSE
    SSE --> EXEC
    EXEC -->|"every other tool"| HELPER
    EXEC -->|"marks + conversation id"| PAINT
    PAINT -->|"named target"| LOCATE
    LOCATE -->|"frame in screen points"| PAINT
    LOCATE -->|"bounded candidate labels"| PAINT
    PAINT -->|"fractions of the surface"| FRAME
    PAINT -->|"placed · refused · unresolved"| EXEC
    PAINT -->|"hit rects · input.setPressWatch"| PRESS["mac helper<br/>PressWatch · one hit"]
    PRESS -->|"input.pressed · index"| PAINT
    PAINT -->|"coachmarkPressed · label"| TURN["root layout<br/>coachmark-press-turn · sendText"]
```

## Completion Notifications

Unseen replies, non-quiet scheduled results, and explicitly identified background results enter the existing `emitNotificationSignal()` pipeline. Completion presentation is resolved independently of urgency: ordinary completions can produce a local banner without becoming high-priority alerts. Local previews require the canonical recipient principal and use targeted `notification_intent` delivery. The existing platform route retains mobile push ownership and acknowledgement handling.

Completion suppression uses the intended recipient's fresh presence in the result conversation. Browser presence requires a visible, focused window; Electron supplies its authoritative window attention. Activity elsewhere on the computer does not count as attending the result. Parent continuations own delegated task and background-tool completion alerts after the user-facing result is persisted. Scheduled runs retain their existing owner, while private output, silent work, and pending child work do not announce completion.

Open desktop-browser tabs keep their existing event stream connected while hidden. Notification permission is requested through an explicit settings action. Same-origin browser tabs coordinate posting through Web Locks and a bounded receipt ledger scoped to account, assistant, and delivery identity. Where those APIs are unavailable, page-local deduplication and a stable OS tag provide best-effort delivery. Closing, freezing, or discarding the tab stops the live-delivery guarantee; reconnect restores normal conversation and feed state.

```mermaid
flowchart LR
    Reply[Final unseen reply] --> Signal[Notification signal]
    Schedule[Scheduled result] --> Signal
    Parent[Persisted parent continuation] --> Signal
    Signal --> Policy[Presence and completion policy]
    Policy --> Local[Recipient-targeted local intent]
    Policy --> Platform[Existing mobile push route]
    Local --> Desktop[Electron notification owner]
    Local --> Browser[Browser tab delivery owner]
```

See [notification delivery](assistant/src/notifications/README.md) and [web lifecycle events](clients/web/docs/EVENT_BUS.md).

## From Me Chat Notifications

Assistant-authored shares from background or scheduled work can create a chat in From me under `assistant-initiated-threads`. `assistant-initiated-thread.ts` resolves promotion for vellum pairing, then verifies the new conversation's source, visibility, placement, and persisted seed before enabling an alert. Successful creation can produce a local banner at the share's original urgency and add the existing mobile push route when configured. Quiet intent, notification suppression, exclusive channel selection, and single-channel routing retain precedence.

The broadcaster pairs vellum first so local and remote taps address the new conversation and message. Reuse and failed persistence do not enable this additional alert; duplicate delivery rows preserve the destination for a missing platform dispatch. The existing bounded wait and accepted-platform metadata coordinate remote and local mobile delivery. macOS uses the live native bridge while running, including hidden and minimized windows. iOS uses the existing APNs route. Android, other Electron clients, and open browser tabs share these transport policies. No historical scan, additional client subscription, or macOS push after Quit is involved.

```mermaid
flowchart LR
    Share[Assistant-authored share] --> Routing[Existing notification routing]
    Routing --> Pair[Vellum conversation pairing]
    Pair --> Verify[New From me chat and seed persisted]
    Verify --> Local[Non-silent local intent]
    Verify --> Platform[Permitted mobile push]
    Local --> Native[Running native client or open browser]
    Platform --> Mobile[Existing APNs and Android delivery]
```

See [From me chat alerts](assistant/src/notifications/README.md#from-me-chat-alerts) for routing, replay, and delivery limits.

## Notification Sender Avatars

A native notification from an assistant is drawn as a message from that assistant: the assistant's avatar is the icon, its name is the first line, the conversation title drops to the second, and the body is unchanged. One drawing spec covers app-originated mobile notifications, browser notifications, and the three Electron shells; remote APNs and FCM pushes carry a picture URL that the platform supplies. Two client-scoped flags are independent and default off. `push-avatar-sender` gates sender metadata in platform pushes and Electron sender presentation. `local-notification-avatar` gates the iOS app-local native owner, Android app-local assistant presentation, and the prepared browser notification icon. Android coordinator ownership negotiation is independent of both presentation flags, so turning sender presentation off does not reopen an unshared delivery route. Neither flag advertises Android token capability or live foreground ownership.

**One disc, one spec.** `packages/avatar-manifest/src/notification-avatar.ts` (the `@vellumai/avatar-manifest/notification-avatar` subpath) owns the drawing: a 256px square holding a disc inscribed in it, filled with the assistant's accent mixed 14% into white (`#ECEFEA` when there is no accent), with custom images center-cover-cropped to fill the circle and character avatars inset 11% from each side. Both are clipped to the same circle the fill uses. The corners stay transparent deliberately, because iOS, Android, and the Windows toast logo slot all circle-crop what they are handed and a square of colour would show through as a ring anywhere that does not. The module is arithmetic and string building with no decoder and no node builtins, so both rasterizers call it: the daemon feeds `notificationAvatarSvg()` to resvg, and the web renderer draws the same geometry on a canvas. `NOTIFICATION_AVATAR_SPEC_VERSION` is part of the renderer's preparation key, so a change to the drawing redraws a disc whose source avatar never moved. Two caps live here and differ on purpose: `NOTIFICATION_AVATAR_MAX_BYTES` bounds the daemon's render, `NOTIFICATION_AVATAR_MAX_LOCAL_BYTES` the PNG the web renderer hands over local IPC.

**The renderer draws it for notifications; the daemon draws it for the desktop wallpaper.** The web renderer rasterizes the disc for every notification this repo posts (see "Renderer preparation" below). The daemon's `assistant/src/avatar/notification-avatar.ts` rasterizes the same spec with resvg for the virtual desktop wallpaper (`assistant/src/desktop/desktop-wallpaper-renderer.ts`). It loads resvg lazily through `assistant/src/avatar/resvg-lazy.ts` because the platform-specific native addon is absent from `bun --compile` binaries and a top-level import would take the daemon down at startup, and it returns `null` rather than throwing when a disc cannot be drawn. The daemon does not send the disc to the platform.

**Ownership is bounded process state.** The renderer prepares an exact scope, assistant, and native-sender identity rather than treating a display name as identity. The iOS local plugin and Android shared coordinator retain bounded prepared generations and terminal delivery results in native process RAM. A bridge timeout, malformed result, blocked post, or other ambiguous completion does not permit JavaScript to schedule a second banner. Android local notifications and data-only FCM normalize correlation, delivery, and request candidates into the same full string key while keeping the numeric notification id separate. WebView reload clears live page ownership but not native coordinator results; native process restart clears those results. Hash-addressed avatar files can outlive either process, but they are presentation caches rather than ownership or delivery ledgers. The canonical status and rollout gates live in [`docs/notification-avatar-local-qa.md`](docs/notification-avatar-local-qa.md).

**The push carries a sender, not a picture.** The platform owns both payload shapes and gates them on `push-avatar-sender`. APNs pushes gain a top-level `sender` block (`id`, `name`, `avatar_url`, `avatar_hash`) beside `aps`, plus `aps.mutable-content: 1` so the extension is allowed to run; the conversation title stays in `aps.alert.title`. FCM pushes to a capable Android shell go data-only, with flat `sender_id`, `sender_name`, `sender_avatar_url`, and `sender_avatar_hash` keys in `data` alongside `title`, `body`, and `channel_id`. A data-only message only reaches a token whose registration claimed the `native-notification-render` capability, which `clients/web/src/runtime/push-registration.ts` sends on the Android upsert from `AndroidPushRegistration.getCapabilities()`. That is a plugin-method presence check rather than a version comparison, so an older shell claims nothing and keeps receiving notification-block pushes. The claim is deliberately not gated on the flag: it says what a shell could render, not what the platform chooses to send.

**iOS has separate remote and local owners.** `clients/ios/App/NotificationService/` is a `UNNotificationServiceExtension` embedded by all three app targets. It handles only APNs delivery: `SenderPayload.parse` requires a non-empty `id`, `name`, and `avatar_hash`; anything less and the push is delivered untouched. With a sender and an avatar in hand, `CommunicationContent.swift` donates an `INSendMessageIntent` whose `sender` is the assistant and whose `conversationIdentifier` is the assistant id (the same grouping macOS uses), makes it a two-recipient group whose `speakableGroupName` is the push title so the title lands on line two, and returns `content.updating(from:)`. `AvatarCache.swift` keeps the picture at `<App Group container>/Library/Caches/notification-avatars/<sha256>.png`: HTTPS only, 512 KB, eight entries evicted oldest-first by mtime, a 6-second monotonic download budget checked between bytes, and the bytes re-hashed before they are drawn, with symlinked or non-regular entries deleted rather than followed. Every failure path delivers the original content through the same one-shot handler, so a rewrite is never partial. App-originated notifications never pass through the extension. Under `local-notification-avatar` and a supported capability, the app-local `SenderNotification` plugin accepts the full-key post and owns submission. An exact prepared identity gates the Communication Notification sender rewrite, not ownership; a missing or stale identity makes the same native owner submit plain content once. The app targets carry `com.apple.developer.usernotifications.communication` and `NSUserActivityTypes = [INSendMessageIntent]`, the extension restates the App Group id in its own `Info.plist` because an entitlement is not Swift-readable. See [`clients/ios/README.md`](clients/ios/README.md#signing-four-profiles-per-environment).

**Android shares one native coordinator.** `SafeMessagingService` is Firebase's message entry point in place of Capacitor's. Notification-block FCM retains the existing Capacitor route. Data-only FCM and app-local requests after the ownership handshake both claim the process-wide `NotificationDeliveryCoordinator`, so FCM-first, SSE-first, simultaneous, slow, and late arrivals converge on one terminal result. The versioned `AndroidPushRegistration` handshake binds live ownership to a page generation and stays separate from the token's `native-notification-render` capability and both presentation flags. `local-notification-avatar` decides whether a qualifying app-local post asks for assistant presentation; it does not select the coordinator owner. Page start, renderer loss, activity destruction, and bridge destruction clear live ownership through the serialized bridge lane without resetting coordinator memory. Negotiated foreground FCM visits the same visible active-conversation policy as SSE; a notification that survives that policy returns to the native coordinator for its only display and sound. `NativePushRenderer` posts a `MessagingStyle` conversation notification on the `vellum-alerts` channel with the assistant as the `Person`, the conversation title as the conversation title, and a long-lived conversation shortcut (at most two, and none for a self-hosted assistant). `AvatarCache.java` keeps the same file shape in the app's own cache directory, `<cacheDir>/notification-avatars/<sha256>.png`, under the same 512 KB and eight-file limits and the same re-hash-before-drawing rule, bounded by a 3-second connect, a 3-second response budget that starts before the response head, and a 2-second read timeout, with the bitmap sampled down to 512px before allocation. Permission or channel blocking is decided before avatar work. After the coordinator claims a key, failures remain native-owned and complete the retained result rather than falling back to a second renderer. See [`clients/android/README.md`](clients/android/README.md#native-notifications).

**Renderer preparation has scoped and legacy holders.** `clients/web/src/hooks/use-notification-avatar-sync.ts` runs across renderer surfaces when either sender flag needs preparation. It draws the disc with `rasterizeNotificationAvatar` and publishes an exact scoped identity snapshot for the mobile local bridges, browser notification path, and desktop sender adapter. It is keyed on the assistant, the spec version, the accent, and the avatar's manifest identity rather than its blob URL, which the query mints fresh on every refetch; an over-cap render is a settled answer that keeps the key, while a transient one buys exactly one redraw. The older module-level avatar singleton at `clients/web/src/runtime/notification-avatar.ts` remains a backward-compatible main-Electron-only publication outside pop-outs, but it does not feed notification delivery. `senderPayload()` in `clients/web/src/runtime/notifications.ts` reads the scoped `getNotificationIdentitySnapshot()` result and attaches `sender` to the `vellum:notifications:show` payload only when `push-avatar-sender` is on and the prepared identity names the active scope and assistant. `packages/ipc-contract` adds `NotificationSender` to `ShowNotificationPayload` with `avatarHash` constrained to 64 lowercase hex characters and `avatarBase64` bounded by the local cap, and the field is `.catch(undefined)` so a malformed decoration costs the avatar rather than the notification. `packages/electron-desktop/src/notifications.ts` decodes the base64 once at the IPC boundary and hands the verified bytes to the client's `create` factory. The macOS and Windows native paths require a file, so `packages/electron-desktop/src/notification-avatar-file.ts` stages those bytes at `<userData>/notification-avatars/<sha256>.png`: it recomputes the digest rather than trusting the name, counts a cache entry as a hit only while its length matches, stamps mtime on every hit, and prunes past the 16 newest while sparing any file younger than ten minutes. `notification-avatar-path.ts` wraps native-path staging so a throw is logged and reported as "no avatar", and `helper-toast-request.ts` derives the helper request. Linux does not read a staged sender file. Its Electron fallback builds a `nativeImage` directly from the verified bytes and passes that image as `icon`.

**macOS posts through a native addon.** Electron exposes no intent API, so `clients/macos/native/notifier/notifier.mm` posts through `UNUserNotificationCenter` and donates an `INSendMessageIntent` itself. The renderer attaches a sender only under `push-avatar-sender` and only when the process-local prepared identity exactly matches the active scope, assistant, and native sender id. The addon handles only notifications that carry that sender; everything else goes through the shared `createElectronNotification`, which makes the flag a kill switch for the native sender path without a new build. After the user grants notification permission, the same flag gates a single native confirmation whose sender identity and prepared avatar are revalidated from memory after the prompt. Denied or unknown permission creates no confirmation, and missing or stale sender data falls back to a plain confirmation. A confirmation failure does not change the granted permission result. Electron's `NotificationPresenterMac` claims the notification center's delegate the moment it is constructed and discards responses for identifiers it does not own, so the addon installs its own delegate in front of it, holds a strong reference to the one it displaced, and forwards everything it does not own there; `src/main/index.ts` builds Electron's presenter deliberately at startup with nothing on screen and then puts the proxy back, and every later post re-asserts it. Action categories are registered up front because `setNotificationCategories:` applies asynchronously and a category first registered in the runloop turn its notification is posted can miss it. `com.apple.developer.usernotifications.communication` is a restricted entitlement that kills an unauthorized app at launch, so it is added at pack time by `scripts/entitlements/derive-communication-entitlements.js` only when a provisioning profile granting it is present, and the intent path fails closed everywhere else. See [`clients/macos/README.md`](clients/macos/README.md#native-notifier).

**Windows and Linux go through the shared seams.** Windows delivers through its native helper, which is already the only path with per-category action buttons: `buildHelperToastRequest` puts the assistant's name in the title, the conversation title in the subtitle, and the staged file path in `avatarPath`, and `NotificationService.cs` emits it as `<image placement="appLogoOverride" hint-crop="circle">` pointing at a `file://` URI built from escaped path segments, with the app name left in the attribution line. Linux has the same helper seam but ships no helper binary, so delivery falls to the shared module's `electron.Notification` path, which passes the disc as `icon` on Linux alone: libnotify draws it as the notification's image and takes the app icon from the desktop entry, while macOS would draw it as a right-side thumbnail and a Windows toast has no icon slot there at all. See [`clients/windows/docs/parity-matrix.md`](clients/windows/docs/parity-matrix.md).

```mermaid
graph TB
    SPEC["packages/avatar-manifest<br/>notification-avatar.ts<br/>256px disc · custom images fill circle<br/>characters inset 11% · accent mixed 14% into white"]

    PUSHFLAG["push-avatar-sender<br/>remote push + Electron sender"]
    LOCALFLAG["local-notification-avatar<br/>iOS local owner<br/>Android sender + browser icon"]
    PLAT["Platform<br/>push sender: id, name,<br/>avatar URL, hash"]

    subgraph "Push"
        APNS["APNs<br/>sender block + mutable-content"]
        FCM["FCM data-only<br/>flat sender_* keys<br/>tokens claiming native-notification-render"]
    end

    NSE["iOS NotificationService<br/>APNs rewrite owner<br/>App Group avatar cache"]
    IOSLOCAL["iOS SenderNotification<br/>app-local one-shot owner<br/>bounded process RAM"]
    HANDSHAKE["Android page-bound handshake<br/>ownership independent of flags"]
    ANDLOCAL["AndroidSenderNotification<br/>app-local native route"]
    AND["Android delivery coordinator<br/>data-only FCM + app-local<br/>bounded process RAM"]
    BROWSER["Browser Notification<br/>prepared icon + plain retry"]

    subgraph "Electron"
        LEGACY["legacy avatar singleton<br/>main Electron only"]
        IPCC["vellum:notifications:show<br/>sender { id, name, base64, hash }"]
        FILE["notification-avatar-file.ts<br/>userData/notification-avatars/&lt;sha256&gt;.png"]
        MACN["macOS notifier addon<br/>delegate proxy in front of Electron"]
        WIN["Windows helper toast<br/>appLogoOverride"]
        LIN["Linux electron.Notification<br/>icon"]
    end

    PREP["use-notification-avatar-sync<br/>scoped preparation<br/>renderer surfaces"]

    SPEC --> PREP
    PUSHFLAG --> PLAT
    PUSHFLAG --> PREP
    LOCALFLAG --> PREP
    PLAT --> APNS --> NSE
    PLAT --> FCM --> AND
    LOCALFLAG --> IOSLOCAL
    HANDSHAKE --> ANDLOCAL --> AND
    LOCALFLAG -->|"assistant presentation"| ANDLOCAL
    LOCALFLAG --> BROWSER
    PREP -->|"sender rewrite input"| IOSLOCAL
    PREP -->|"sender presentation input"| ANDLOCAL
    PREP -->|"icon"| BROWSER
    PREP -->|"legacy publication"| LEGACY
    PREP -->|"scoped snapshot"| IPCC
    PUSHFLAG --> IPCC
    IPCC --> FILE
    FILE --> MACN
    FILE --> WIN
    IPCC --> LIN
```

## Activation Progress

The activation checklist is a first-run nudge: a short list of starter tasks the client offers, and a record of how far each one got. The catalog (copy, icons, ordering) lives in `clients/web`; the daemon stores only opaque task and list identifiers, so the list can change without a migration. State lives in one file, `<workspace>/data/activation-progress.json`, owned by `assistant/src/activation/progress-store.ts`.

Launching a task is three writes in a fixed order: create a **background conversation**, call `POST /v1/activation/tasks/:taskId/start` to link the task to it, then send the task's prompt. The link is recorded before the prompt is sent because a turn that finishes before the link exists would complete against a conversation the daemon has no task for, and the row would sit on Working forever. A conversation belongs to at most one task: starting a second task into a conversation another `started` task points at unlinks the first in the same write, so the lookups that follow always resolve exactly one record.

While the conversation works, every `tool_use` bumps that task's `stepCount` (throttled, with a trailing flush, so a burst of tool calls is one write and one broadcast). Which conversations carry a task is mirrored in memory, so a tool call in any other conversation costs a map lookup and never reads the progress file; because the schedule and memory workers hold their own copy of that index, a lookup that finds no link re-checks the file's size and mtime before believing it, so a link another process wrote is picked up on the next tool call. At the turn boundary a completed turn marks the task `done` unless it ended waiting on the user (an open question or confirmation prompt, or an interactive surface still awaiting an action), in which case the answer's turn finishes it. Those signals are structural, so a clarifying question asked in prose alone still completes the task: telling that apart is a judgement call, and the fix is an assistant-judged turn outcome rather than a heuristic. The files it attached are recorded from the attachments that actually resolved and persisted rather than from the raw directives, capped and de-duplicated by path, and narrowed to the assistant's own workspace: a host file the user approved a read of is dropped, and what is kept is stored workspace-relative, so no absolute host path reaches a client. The completion fires ahead of the turn-boundary Git commit, so a commit that fails or is deferred cannot leave a finished task showing as still running.

Reads degrade: a missing or corrupt file is "nothing started yet". A file stamped with a newer schema version is the one read that does not degrade to a rewrite: its fields are served as far as they still parse, each through the same validator an ordinary read applies, and the store turns read-only so a rollback cannot erase a document a later build wrote. Writes do not degrade: a write that cannot land rejects, so `POST` answers 500 rather than echoing state the next `GET` would contradict, and a write against a newer document answers 409 rather than reporting a persistence that never happened. The turn hooks are the exception by design; they are fire-and-forget and log instead. Every write that changes visible state publishes the `activation:progress` sync tag, carrying the client that made it so that client can suppress its own echo, and sibling clients refetch `GET /v1/activation/progress`. A turn running in a sidecar worker hands the publish to the daemon, where the SSE subscribers live.

```mermaid
graph LR
    CLIENT["Web client<br/>task catalog + pill"]
    CONV["Background conversation<br/>(task prompt)"]
    START["POST /v1/activation/tasks/:id/start<br/>links task to conversation"]
    LOOP["Agent loop"]
    TOOL["onActivationToolCall<br/>throttled stepCount bump"]
    DONE["onActivationTurnComplete<br/>status=done + artifacts<br/>(unless the turn ended awaiting the user)"]
    ATT["resolveAssistantAttachments<br/>persisted workspace files only"]
    STORE["activation-progress.json<br/>serialized atomic writes"]
    SYNC["sync_changed<br/>activation:progress"]
    GET["GET /v1/activation/progress"]

    CLIENT -->|"1. create"| CONV
    CLIENT -->|"2. link"| START
    CLIENT -->|"3. send prompt"| CONV
    CONV --> LOOP
    START --> STORE
    LOOP -->|"tool_use"| TOOL
    LOOP -->|"turn completed"| DONE
    ATT --> DONE
    TOOL --> STORE
    DONE --> STORE
    STORE --> SYNC
    SYNC -->|"invalidate"| CLIENT
    CLIENT --> GET
    GET --> STORE
```

## Composer Configuration

The shared web composer uses one configuration controller for its plus-menu popover and touch bottom sheet. Model refers to an existing inference profile. Settings open as collapsed summary rows, with one group expanded at a time. All models replaces the content with a grouped, scrolling list; mobile preserves the sheet height during this transition. Autonomy maps to the existing `none`, `low`, `medium`, and `high` risk thresholds; it introduces no new approval policy. Existing conversations retain their overrides. A real draft snapshots the user's last-used choices once, with assistant defaults as fallback, then passes its `inferenceProfile` and `riskThreshold` on the first message. Settings writes are serialized per conversation and field. The send control waits for pending writes. Visible modes retain catalog order when selected. Autonomy choices apply directly. The selected autonomy and model appear in the menu summary rows. The composer exposes them through its plus button, with no separate current-settings controls or display toggle.

The composer and send pipeline share `draft-composer-configuration` to initialize each real draft once. The send pipeline resolves capabilities and canonical settings before reading first-message overrides, including URL and onboarding auto-sends. Connection close and open events immediately clear cached capabilities so upgrades and rollbacks require a fresh endpoint-support check before an uninitialized draft captures defaults. A settings read failure uses the normal failed-send rollback, retaining the message text for retry without sending under a different autonomy level. If persisting the first-send autonomy fails, the assistant rolls back an empty, server-minted chat; existing and keyed chats remain available for retry. Onboarding bookkeeping waits until the required autonomy write succeeds, so a rolled-back attempt cannot end onboarding. Preference writes enter their queue in selection order, and favorite updates read the current config cache so newly created profiles are included.

`GET/PATCH /v1/composer/settings` uses the authenticated actor principal forwarded by the gateway, with the existing local-guardian resolution for local sessions. The assistant stores favorites and last-used choices under `<workspace>/data/composer-preferences/<sha256-principal>.json`, using atomic replacement. Patches preserve omitted fields. These files are additive; existing configuration and conversation storage formats are unchanged. `healthz.capabilities.composerSettings` gates the new endpoint and draft-autonomy support. Older assistants retain existing-conversation controls.

Preference writes publish `sync_changed` with `assistant:self:composerPreferences`. Web clients refetch preferences and conversation threshold overrides; reconnect also refreshes these resources.

Native picker inputs stay mounted outside the form and overlay while the operating system owns file selection. Settings content and attachment actions have shared Storybook coverage for desktop, mobile, expanded mode lists, loading, and older assistants.

## Maintenance Rule

When architecture changes, update the relevant domain architecture document(s) above and keep this index aligned.
