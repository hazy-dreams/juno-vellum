/** The gateway's own calls to the assistant, over the private line. */

import { z } from "zod";

import type { ScopeOption, DirectoryScopeOption } from "../risk/risk-types.js";
import { callAssistant } from "../runtime/assistant-line.js";

const CALL_TIMEOUT_MS = 30_000; // 30s to accommodate LLM latency

const AnswerSchema = z.object({
  result: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
});

/** The assistant answered {@link ipcCallAssistant} with an error. */
export class IpcHandlerError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(message: string, statusCode: number, code: string) {
    super(message);
    this.name = "IpcHandlerError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** No usable answer to {@link ipcCallAssistant}: unreachable, or out of time. */
export class IpcTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IpcTransportError";
  }
}

/**
 * Call one of the assistant's methods and return its result. Throws
 * {@link IpcHandlerError} when the assistant answers with an error and
 * {@link IpcTransportError} when it doesn't answer within `timeoutMs`.
 */
export async function ipcCallAssistant(
  method: string,
  params: Record<string, unknown> = {},
  { timeoutMs = CALL_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<unknown> {
  let status: number;
  let body: z.infer<typeof AnswerSchema>;
  try {
    const response = await callAssistant(method, params, timeoutMs);
    status = response.status;
    body = AnswerSchema.parse(await response.json());
  } catch (err) {
    throw new IpcTransportError(
      err instanceof Error ? err.message : String(err),
    );
  }
  if (body.error) {
    throw new IpcHandlerError(body.error.message, status, body.error.code);
  }
  return body.result;
}

// ---------------------------------------------------------------------------
// Typed helpers
// ---------------------------------------------------------------------------

export interface SuggestTrustRuleRequest {
  tool: string;
  command: string;
  riskAssessment: {
    risk: string;
    reasoning: string;
    reasonDescription: string;
  };
  scopeOptions: ScopeOption[];
  directoryScopeOptions?: DirectoryScopeOption[];
  currentThreshold: string; // "low" | "medium" | "high"
  intent: "auto_approve" | "escalate";
  existingRule?: {
    id: string;
    pattern: string;
    risk: string;
  };
}

export interface SuggestTrustRuleResponse {
  pattern: string;
  risk: string; // "low" | "medium" | "high"
  scope?: string;
  description: string;
  scopeOptions: ScopeOption[];
  directoryScopeOptions?: DirectoryScopeOption[];
}

/**
 * Ask the assistant daemon to suggest a trust rule for a command invocation.
 *
 * Throws if the assistant returns an error or an unexpected response shape.
 */
export async function ipcSuggestTrustRule(
  params: SuggestTrustRuleRequest,
): Promise<SuggestTrustRuleResponse> {
  const result = await ipcCallAssistant("suggest_trust_rule", {
    body: params,
  } as unknown as Record<string, unknown>);
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error("ipcSuggestTrustRule: unexpected response shape");
  }
  return result as SuggestTrustRuleResponse;
}
