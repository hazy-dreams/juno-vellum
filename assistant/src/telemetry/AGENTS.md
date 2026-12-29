# Telemetry — Agent Instructions

## Wire contract

`telemetry-wire.generated.ts` (in this directory) holds the wire schema and type of every telemetry event. Nothing in this repository regenerates it, so a change to it is a source edit that must land together with everything derived from it: the drift guards in `types.ts`, the fixtures, the payload-order pin, and `assistant/openapi.yaml` (see "Adding a new event type" below).

`types.ts` is the override layer on top of it: simple events flow through `WireEventMap` without restating fields, so their construction sites get excess-property/missing-field errors when the contract moves. Events where the daemon's type is intentionally richer live in `Overrides`, each pinned to the wire type by compile-time guards covering both drift directions: `_*Narrows` (daemon values stay wire-assignable, which catches a tightened wire schema) and `_*KeysExist` (the daemon emits no field the wire no longer declares, which catches a removed or renamed wire field that structural subtyping would otherwise let through silently). Daemon-only events live in `Extensions`. A red guard or a failing `types.test.ts` means the wire schema and the daemon type disagree: reconcile the override to the wire shape, don't loosen the guard.

Pre-flush validation (`telemetry-wire-validation.ts`) checks outgoing events against the wire schemas and logs any that do not match; it is observability only and never blocks or mutates the batch.

## Adding a new event type

Add the schema to `telemetry-wire.generated.ts` before the emitter: the event's schema and type, its `WireEventMap` entry, and its member in the `telemetryEventSchema` union. An event whose type has no wire schema is still sent and its outbox row is still deleted once the batch is accepted, so the only sign that it is missing is a log line from pre-flush validation.

The same change carries three more touchpoints: a sample in `__tests__/telemetry-event-fixtures.ts` (with a `types.ts` alias when the sample wants one), the payload-order pin in `telemetry-event-sources.test.ts`, and a regenerated `assistant/openapi.yaml`.

### Emitting an outbox-backed event

For a normal (outbox-backed) event, `OUTBOX_TELEMETRY_EVENT_NAMES` (in `types.ts`) and its flush source (in `telemetry-event-sources.ts`) are both **derived from the wire contract**, so a new type is outbox-backed and flushed automatically. Call the generic, fully-typed recorder from your feature code:

```ts
import { recordTelemetryEvent } from "./telemetry-events-outbox.js";

recordTelemetryEvent(
  "my_new_event",
  { some_field: value, conversation_id: conversationId ?? null },
  { conversationId },
);
```

`recordTelemetryEvent` stamps the base fields (`type`, `daemon_event_id`, `recorded_at`, `assistant_version`) and gates on consent — dropping only on a confirmed `share_analytics` opt-out; an unknown consent state (cold cache) records, because consent is enforced again at flush time and a record-time drop would destroy the event permanently. Unknown-state buffering is bounded: the reporter prunes outbox rows older than `OUTBOX_MAX_ROW_AGE_MS` (30 days) at the start of every flush cycle, in every consent state, so a permanently-unknown state cannot grow the outbox forever. The `fields` argument is typed as everything except the base fields.

Beyond the touchpoints above, source edits in this directory are needed **only** to override a default:

- **Watermark-flushed** (the type has its own high-volume table, not the outbox): add it to `WATERMARK_TELEMETRY_EVENT_NAMES` in `types.ts` and add its source to `WATERMARK_TELEMETRY_EVENT_SOURCES`.
- **Custom flush behavior** (a non-default per-type source — e.g. re-checking consent at flush time): map the type to a custom source factory in `OUTBOX_SOURCE_FACTORY` in `telemetry-event-sources.ts`. (No type currently needs one — every outbox event, `onboarding_research` included, flushes through the default `outboxSource` under `share_analytics`.)
- **Daemon-partition flush** (needs live in-process state, like `turn`): add its source to `DAEMON_TELEMETRY_EVENT_SOURCES`.
- **Richer daemon type** than the wire: add an `Overrides` entry in `types.ts` with the drift guards (see the wire-contract section above).

If the type previously existed daemon-only, also move it out of `Extensions` in `types.ts`.

**For a new event type, prefer calling `recordTelemetryEvent` directly** rather than adding a `record<Thing>Event` store wrapper. A wrapper that only renames camelCase fields to the snake-case wire shape is gratuitous indirection now that `recordTelemetryEvent`'s `fields` argument is fully typed from the wire. Add a store module only when it earns its keep: clamp values to the wire bounds (`config-setting-events-store.ts`), stamp a custom deterministic `daemon_event_id` via `recordTelemetryOutboxEvent` (`onboarding-research-events-store.ts`), aggregate multiple events (`auth-fallback-events-store.ts`), centralize a non-trivial mapping reused across many call sites (`watchdog-events-store.ts`), or provide a stable, mockable seam for tests (`skill-loaded-events-store.ts`).

The generic outbox also self-heals: rows for a type later removed or renamed in the wire schemas are drained by the synthetic orphan-drain source (`orphanOutboxDrainSource` in `telemetry-event-sources.ts`), so a retired type needs no cleanup step here.

## Frozen: the `memory_tier` watchdog contract

`memory-tier-reporter.ts` emits a watchdog event with `check_name` `memory_tier` carrying the assistant's coarse memory tier in `detail.tier` — one of `off`, `v1`, `v2`, `v3`, derived by `memoryTier()` (`config/memory-tier.ts`). It re-asserts at boot and on a six-hour interval, so the series is a heartbeat rather than an edge log.

Recorded events are grouped by the check name and those exact bucket values, so **both are frozen**: renaming the check or changing a bucket string silently splits the series instead of failing a build. Retiring a tier (see `plugins/defaults/memory/AGENTS.md`'s deletion runbooks) makes a bucket unreachable, but its string stays in the contract.
