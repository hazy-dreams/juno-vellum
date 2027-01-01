import os from "node:os";
import path from "node:path";

import { SEEDS } from "@vellumai/environments";

import { resolveEnvironmentName } from "./environment";
import {
  assertSafePathSegment,
  resolveConfigHome,
  resolveDataHome,
  type LocalPathOptions,
} from "./paths";

const PRODUCTION_ENVIRONMENT_NAME = "production";

export interface LocalEndpointConfig {
  lockfilePaths: string[];
  configDir: string;
  webUrl: string;
  platformUrl: string;
}

/**
 * Resolve config from environment variables. Accepts any environment-shaped
 * map, including `process.env` (whose values are `string | undefined`) and the
 * Vite plugin's `loadEnv` result.
 */
export function resolveLocalConfigFromEnv(
  env: Record<string, string | undefined>,
  options: LocalPathOptions = {},
): LocalEndpointConfig {
  const vellumEnv = resolveEnvironmentName(env, options);
  const seed = SEEDS[vellumEnv] ?? SEEDS[PRODUCTION_ENVIRONMENT_NAME]!;

  return {
    lockfilePaths: resolveLockfilePaths(env, options),
    configDir: resolveConfigDir(env, options),
    webUrl: env.VELLUM_WEB_URL || seed.webUrl,
    platformUrl: env.VELLUM_PLATFORM_URL || seed.platformUrl,
  };
}

export function resolveLockfilePaths(
  env: Record<string, string | undefined>,
  options: LocalPathOptions = {},
): string[] {
  const vellumEnv = resolveEnvironmentName(env, options);
  const lockfileDir = Object.hasOwn(options, "lockfileDirOverride")
    ? options.lockfileDirOverride
    : env.VELLUM_LOCKFILE_DIR?.trim();

  if (vellumEnv === PRODUCTION_ENVIRONMENT_NAME) {
    const dir = lockfileDir ?? options.homeDir ?? os.homedir();
    return [
      path.join(dir, ".vellum.lock.json"),
      path.join(dir, ".vellum.lockfile.json"),
    ];
  }

  const dir = lockfileDir ?? resolveConfigDir(env, options);
  return [path.join(dir, "lockfile.json")];
}

export function resolveConfigDir(
  env: Record<string, string | undefined>,
  options: LocalPathOptions = {},
): string {
  if (options.configDirOverride) {
    return options.configDirOverride;
  }
  return path.join(
    resolveConfigHome(env, options),
    environmentDirectoryName(resolveEnvironmentName(env, options)),
  );
}

function environmentDirectoryName(vellumEnv: string): string {
  assertSafePathSegment(vellumEnv, "environment name");
  return vellumEnv === PRODUCTION_ENVIRONMENT_NAME
    ? "vellum"
    : `vellum-${vellumEnv}`;
}

export function resolveRuntimeDir(
  env: Record<string, string | undefined>,
  options: LocalPathOptions = {},
): string {
  return path.join(
    resolveDataHome(env, options),
    environmentDirectoryName(resolveEnvironmentName(env, options)),
  );
}

export function resolveLogDir(
  env: Record<string, string | undefined>,
  options: LocalPathOptions = {},
): string {
  return path.join(resolveConfigDir(env, options), "logs");
}

export function resolveAssistantsDir(
  env: Record<string, string | undefined>,
  options: LocalPathOptions = {},
): string {
  return path.join(resolveRuntimeDir(env, options), "assistants");
}

export function resolveInstanceDir(
  env: Record<string, string | undefined>,
  assistantId: string,
  options: LocalPathOptions = {},
): string {
  assertSafePathSegment(assistantId, "assistant ID");
  return path.join(resolveAssistantsDir(env, options), assistantId);
}

/**
 * The on-disk location of an assistant's guardian token, given an already
 * resolved config dir. The single source of truth for this path so the CLI
 * writer and every host-seam reader agree — a divergence here is what leaves a
 * freshly leased token unreadable and bricks the connect.
 */
export function guardianTokenPath(
  configDir: string,
  assistantId: string,
): string {
  assertSafePathSegment(assistantId, "assistant ID");
  return path.join(
    configDir,
    "assistants",
    assistantId,
    "guardian-token.json",
  );
}
