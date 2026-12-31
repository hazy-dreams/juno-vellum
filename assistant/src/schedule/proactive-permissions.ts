import { accessSync, constants } from "node:fs";
import { resolve } from "node:path";

import { z } from "zod";

import { getTool } from "../tools/registry.js";
import { SCRIPT_PATH_PATTERN } from "../tools/terminal/script-call.js";
import { getWorkspaceDir } from "../util/platform.js";

/** What a `proactive` schedule may use. A schedule without one has full access. */
const proactivePermissionsSchema = z.strictObject({
  tools: z.array(z.string()).default([]),
  /** Paths the run may call through `bash`, relative to the workspace. */
  scripts: z
    .array(
      z
        .string()
        .regex(
          SCRIPT_PATH_PATTERN,
          "a script is the path of one file, like scripts/read-mail, without arguments",
        ),
    )
    .default([]),
});

export type ProactivePermissions = z.infer<typeof proactivePermissionsSchema>;

/** Validate permissions about to be saved. Throws with a message for the caller. */
export function parseNewProactivePermissions(
  input: unknown,
): ProactivePermissions {
  const parsed = proactivePermissionsSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error(z.prettifyError(parsed.error));
  }
  const { tools, scripts } = parsed.data;
  const unknownTool = tools.find((name) => !getTool(name));
  if (unknownTool !== undefined) {
    throw new Error(`there is no tool named "${unknownTool}"`);
  }
  for (const script of scripts) {
    try {
      accessSync(resolve(getWorkspaceDir(), script), constants.X_OK);
    } catch {
      throw new Error(`"${script}" doesn't exist or isn't executable`);
    }
  }
  return parsed.data;
}

/** Permissions as saved: null is full access, and unreadable ones allow nothing. */
export function readProactivePermissions(
  stored: unknown,
): ProactivePermissions | null {
  if (stored == null) {
    return null;
  }
  const parsed = proactivePermissionsSchema.safeParse(stored);
  return parsed.success ? parsed.data : { tools: [], scripts: [] };
}
