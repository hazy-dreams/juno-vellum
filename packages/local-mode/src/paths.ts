import os from "node:os";
import path from "node:path";

export interface LocalPathOptions {
  homeDir?: string;
  environmentName?: string;
  configDirOverride?: string;
  lockfileDirOverride?: string;
}

export function resolveConfigHome(
  env: Record<string, string | undefined>,
  options: LocalPathOptions = {},
): string {
  return (
    env.XDG_CONFIG_HOME?.trim() ||
    path.join(options.homeDir ?? os.homedir(), ".config")
  );
}

export function resolveDataHome(
  env: Record<string, string | undefined>,
  options: LocalPathOptions = {},
): string {
  return (
    env.XDG_DATA_HOME?.trim() ||
    path.join(options.homeDir ?? os.homedir(), ".local", "share")
  );
}

export function assertSafePathSegment(value: string, label: string): void {
  if (!value || /[/\\\0]/.test(value) || /^\.{1,2}$/.test(value)) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
}
