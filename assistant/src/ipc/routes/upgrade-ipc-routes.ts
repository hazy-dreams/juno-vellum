/**
 * IPC-only route behind `assistant upgrade`. The assistant's own shell can't
 * replace the installed version, so the assistant process launches the upgrade.
 * Without an HTTP route, only something on this machine can start one.
 */

import { z } from "zod";

import { BadRequestError } from "../../runtime/routes/errors.js";
import type { RouteHandlerArgs } from "../../runtime/routes/types.js";
import { beginSelfUpgrade } from "../../runtime/self-lifecycle.js";

const UpgradeParamsSchema = z.object({
  version: z.string().regex(/^(latest|v?\d+\.\d+\.\d+[0-9A-Za-z.+-]*)$/),
});

async function handleUpgrade({
  body = {},
}: RouteHandlerArgs): Promise<{ message: string }> {
  const params = UpgradeParamsSchema.safeParse(body);
  if (!params.success) {
    throw new BadRequestError(
      'Name a release to upgrade to, like "1.2.3" or "latest".',
    );
  }
  return { message: await beginSelfUpgrade(params.data.version) };
}

export const UPGRADE_IPC_METHODS: Record<
  string,
  (args: RouteHandlerArgs) => unknown
> = {
  upgrade_assistant: handleUpgrade,
};
