/**
 * Channel turns waiting for a conversation's running turn, so that turn can
 * hand over at its next checkpoint when a person's message is waiting.
 *
 * They wait outside the conversation's own queue (see
 * `runtime/routes/inbound-stages/channel-turn-admission.ts`), which is why
 * `Conversation.canHandoffAtCheckpoint` has to look here too.
 */
import { sameTrustIdentity, type TrustContext } from "./trust-context-types.js";

interface WaitingChannelTurn {
  trust: TrustContext;
  /** A message the sender wrote, not one such as a reaction. */
  isSenderMessage: boolean;
}

/** Per conversation, in the order the turns will run. */
const waitingTurns = new Map<string, Set<WaitingChannelTurn>>();

/** Record a waiting turn. Call the returned function once it stops waiting. */
export function trackWaitingChannelTurn(
  conversationId: string,
  waiting: WaitingChannelTurn,
): () => void {
  const turns = waitingTurns.get(conversationId) ?? new Set();
  waitingTurns.set(conversationId, turns);
  const turn = { ...waiting };
  turns.add(turn);
  return () => {
    turns.delete(turn);
    if (turns.size === 0 && waitingTurns.get(conversationId) === turns) {
      waitingTurns.delete(conversationId);
    }
  };
}

/**
 * Whether this sender may cut the running turn short. The guardian and the
 * turn's own requester may. Anyone else waits for the turn to finish, because
 * the turn that follows runs as them and could not resume the work.
 */
export function mayCutTurnShort(
  sender: TrustContext,
  runningTurnTrust: TrustContext | undefined,
): boolean {
  return (
    sender.trustClass === "guardian" ||
    sameTrustIdentity(sender, runningTurnTrust)
  );
}

/**
 * Whether a waiting message may take over from the running turn. Turns run in
 * arrival order, so a message behind one that may not waits too.
 */
export function waitingChannelTurnMayTakeOver(
  conversationId: string,
  runningTurnTrust: TrustContext | undefined,
): boolean {
  for (const turn of waitingTurns.get(conversationId) ?? []) {
    if (!mayCutTurnShort(turn.trust, runningTurnTrust)) {
      return false;
    }
    if (turn.isSenderMessage) {
      return true;
    }
  }
  return false;
}

/** Whether any channel turn is waiting for this conversation. */
export function hasWaitingChannelTurn(conversationId: string): boolean {
  return waitingTurns.has(conversationId);
}

let lastArrival = 0;

/** When a channel message arrived, always later than any before it. */
export function nextArrival(): number {
  lastArrival = Math.max(Date.now(), lastArrival + 1);
  return lastArrival;
}

/** Per conversation, when each sender's latest stop arrived. */
const stops = new Map<string, Array<{ sender: TrustContext; at: number }>>();

/**
 * Remember a stop, for messages that arrived before it and have not started.
 * They can be in line, waiting for a retry, or still loading history or
 * transcribing audio. Stops can be recorded out of order; the latest counts.
 */
export function recordStop(
  conversationId: string,
  sender: TrustContext,
  at: number,
): void {
  const recorded = stops.get(conversationId) ?? [];
  const own = recorded.find((stop) => sameTrustIdentity(stop.sender, sender));
  if (own) {
    own.at = Math.max(own.at, at);
  } else {
    stops.set(conversationId, [...recorded, { sender, at }]);
  }
}

/** Whether a stop that covers this sender's message arrived after it. */
export function wasStoppedSince(
  conversationId: string,
  sender: TrustContext,
  arrival: number,
): boolean {
  return (stops.get(conversationId) ?? []).some(
    (stop) => stop.at > arrival && mayCutTurnShort(stop.sender, sender),
  );
}
