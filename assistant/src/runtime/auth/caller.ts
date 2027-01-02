import { CALLER_HEADER } from "@vellumai/ipc-server-utils";
import { z } from "zod";

import { DAEMON_INTERNAL_ASSISTANT_ID } from "../assistant-scope.js";
import { resolveScopeProfile } from "./scopes.js";
import { parseSub } from "./subject.js";
import { type AuthContext, SCOPE_PROFILES } from "./types.js";

const CallerSchema = z.object({
  subject: z.string(),
  scopeProfile: z.enum(SCOPE_PROFILES),
});

/**
 * Who the gateway says `req` is from, or null when it names nobody it could
 * have checked. Nothing here verifies the claim: only the gateway can reach
 * the private line, and it sets this header on every request.
 */
export function readCaller(req: Request): AuthContext | null {
  let header: unknown;
  try {
    header = JSON.parse(req.headers.get(CALLER_HEADER) ?? "");
  } catch {
    return null;
  }
  const caller = CallerSchema.safeParse(header);
  if (!caller.success) {
    return null;
  }
  const { subject, scopeProfile } = caller.data;
  const parsed = parseSub(subject);
  if (!parsed.ok) {
    return null;
  }
  return {
    subject,
    principalType: parsed.principalType,
    assistantId: DAEMON_INTERNAL_ASSISTANT_ID,
    actorPrincipalId: parsed.actorPrincipalId,
    conversationId: parsed.conversationId,
    scopeProfile,
    scopes: resolveScopeProfile(scopeProfile),
  };
}
