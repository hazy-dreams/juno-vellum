import {
  type CliInvocation,
  runSleep,
  runWake,
  type WakeResult,
} from "@vellumai/local-mode";

import { isCompiledCli } from "./local.js";

function selfInvocation(): CliInvocation {
  return isCompiledCli()
    ? { command: process.execPath, baseArgs: [] }
    : { command: process.execPath, baseArgs: [process.argv[1]] };
}

export function startAssistant(assistantId: string): Promise<WakeResult> {
  return runWake(selfInvocation(), assistantId);
}

/** Stops the assistant, then starts it again. Returns what went wrong, if anything. */
export async function restartAssistant(assistantId: string): Promise<string[]> {
  const errors: string[] = [];
  const stopped = await runSleep(selfInvocation(), assistantId);
  if (!stopped.ok) {
    errors.push(`could not stop the assistant: ${stopped.error}`);
  }
  // A stop that failed partway can leave services down, and wake only starts
  // what is not running.
  const started = await startAssistant(assistantId);
  if (!started.ok) {
    errors.push(`could not start the assistant: ${started.error}`);
  }
  return errors;
}
