/**
 * Reads a plugin directory: its manifest, its presentation fields, and the
 * files its `hooks/` and `tools/` folders contribute.
 *
 * Loading happens elsewhere. `mtime-cache.ts` brings plugins and their tools
 * up, `../hooks/hook-loader.ts` loads hooks, and both import files through
 * `surface-import.ts`, which applies the timeout.
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

import { z } from "zod";

import { PLUGIN_SECRET_PATTERN_LIMITS } from "../security/plugin-secret-patterns.js";
import { getLogger } from "../util/logger.js";
import {
  LEGACY_PLUGIN_MANIFEST,
  readPluginManifest,
} from "../util/plugin-manifest.js";
import type { PluginCredentialKeyPattern, PluginManifest } from "./types.js";

const log = getLogger("external-plugin-loader");

interface LegacyPluginFields extends Record<string, unknown> {
  readonly credentialKeyPatterns?: unknown;
  readonly displayName?: string;
  readonly icon?: string;
}

/**
 * Shape-level caps for the `credentialKeyPatterns` manifest field. The
 * security grammar for what makes a *safe* pattern (anchored prefix, ReDoS
 * bounds) is owned by the secret-pattern registry that consumes the parsed
 * field — this schema only bounds sizes so a manifest cannot smuggle in
 * unbounded data. The bounds themselves come from
 * {@link PLUGIN_SECRET_PATTERN_LIMITS} so the two layers cannot drift. A
 * pattern can never be shorter than its required literal prefix, so
 * `minLiteralPrefix` doubles as the shape-level length floor.
 */
const CredentialKeyPatternsSchema = z
  .array(
    z.object({
      label: z.string().min(1).max(PLUGIN_SECRET_PATTERN_LIMITS.maxLabelLength),
      pattern: z
        .string()
        .min(PLUGIN_SECRET_PATTERN_LIMITS.minLiteralPrefix)
        .max(PLUGIN_SECRET_PATTERN_LIMITS.maxSourceLength),
    }),
  )
  .max(PLUGIN_SECRET_PATTERN_LIMITS.maxPatternsPerPlugin);

/**
 * Shape-validate a raw `credentialKeyPatterns` value from a plugin
 * `package.json`. A malformed value degrades to `undefined` with a logged
 * warning — it must never fail plugin load (daemon startup philosophy:
 * subsystem failures never block).
 */
function parseCredentialKeyPatterns(
  raw: unknown,
  pluginDir: string,
): PluginCredentialKeyPattern[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const parsed = CredentialKeyPatternsSchema.safeParse(raw);
  if (!parsed.success) {
    log.warn(
      { pluginDir, err: parsed.error },
      `package.json at ${pluginDir} has a malformed credentialKeyPatterns field — ignoring it`,
    );
    return undefined;
  }
  return parsed.data;
}

export function toToolNameSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "tool";
}

export function deriveToolName(toolFileBaseName: string): string {
  return toToolNameSegment(toolFileBaseName);
}

/**
 * Dynamic-import `absolutePath` and return its default export. Throws when
 * the module has no default export — callers attribute the error.
 *
 * Note: Bun caches dynamic `import()` by URL and does not bust on query
 * string or hash changes, so hot-reload of hook *content* within the same
 * process is limited. A process restart picks up all changes.
 */
export async function importDefault<T>(absolutePath: string): Promise<T> {
  const url = pathToFileURL(absolutePath).href;
  const mod = (await import(url)) as { default?: T };
  if (mod.default === undefined) {
    throw new Error(
      `module ${absolutePath} has no default export — external plugins must default-export their interface surfaces`,
    );
  }
  return mod.default;
}

export interface SurfaceFile {
  /** Basename without `.js`/`.ts` extension. */
  readonly name: string;
  /** Absolute path on disk. */
  readonly path: string;
}

/**
 * List every `.js`/`.ts` file directly under `dir`, deduplicating `.js`
 * over `.ts` when both are present for the same basename. Returns entries
 * sorted by basename so plugin authors get a deterministic per-plugin
 * registration sequence; cross-plugin order remains the registry's job.
 *
 * Used to walk both `hooks/` and `tools/` — neither surface needs
 * subdirectory recursion today, so this stays flat on purpose.
 */
export function listSurfaceDir(dir: string): SurfaceFile[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    return [];
  }
  const entries = readdirSync(dir);
  const byBase = new Map<string, string>();
  for (const entry of entries) {
    // `.d.ts` declaration files are TypeScript type-only artifacts shipped
    // alongside compiled `.js`. They have no default-exported runtime
    // function and would crash `importDefault`, so the walker filters
    // them out before the `.js`/`.ts` extension check.
    if (entry.endsWith(".d.ts")) {
      continue;
    }
    const base =
      entry.endsWith(".js") || entry.endsWith(".ts")
        ? entry.slice(0, -3)
        : null;
    if (base === null) {
      continue;
    }
    const existing = byBase.get(base);
    if (
      existing === undefined ||
      (existing.endsWith(".ts") && entry.endsWith(".js"))
    ) {
      byBase.set(base, entry);
    }
  }
  return [...byBase.keys()]
    .sort()
    .map((name) => ({ name, path: join(dir, byBase.get(name)!) }));
}

/**
 * How a plugin presents itself: its title, its one line, its glyph.
 *
 * Every field is optional and none of them gate anything. A surface that
 * shows a plugin falls back rather than hiding it, so a missing `icon`
 * costs an icon and not the row.
 */
export interface PluginPresentation {
  displayName?: string;
  description?: string;
  icon?: string;
}

/**
 * Read a plugin's presentation fields from its manifest.
 *
 * Separate from {@link parsePluginManifest} because the two answer different
 * questions: that one decides whether a plugin is loadable, this one only
 * dresses it for display. An unreadable or invalid manifest yields `undefined`
 * here rather than an error, since a caller showing a plugin has already
 * established it exists.
 */
export async function parsePluginPresentation(
  pluginDir: string,
): Promise<PluginPresentation | undefined> {
  try {
    const manifest = readPluginManifest(pluginDir);
    const legacyFields = manifest.raw as LegacyPluginFields;
    return {
      displayName:
        manifest.source === LEGACY_PLUGIN_MANIFEST
          ? legacyFields.displayName
          : manifest.name,
      description: manifest.description,
      icon:
        manifest.source === LEGACY_PLUGIN_MANIFEST
          ? legacyFields.icon
          : undefined,
    };
  } catch {
    return undefined;
  }
}

/**
 * Parse a plugin's selected manifest from disk. Returns the plugin
 * identity (its install directory name), version, and any declared
 * legacy `credentialKeyPatterns`, or `undefined` when the manifest is
 * missing, unparseable, or fails schema validation.
 *
 * The identity is the directory name (the slug the plugin was installed
 * under), not `package.json` `name`, because plugin lists, enable/disable,
 * per-chat scoping and skill ownership all key off the directory.
 *
 * `quiet` suppresses the failure logs, for callers that poll on a timer and
 * surface the failure through their own channel (e.g. the schedule
 * reconciler's per-day deduped notification).
 */
export async function parsePluginManifest(
  pluginDir: string,
  opts: { quiet?: boolean } = {},
): Promise<
  Pick<PluginManifest, "name" | "version" | "credentialKeyPatterns"> | undefined
> {
  let resolvedManifest: ReturnType<typeof readPluginManifest>;
  try {
    resolvedManifest = readPluginManifest(pluginDir);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (!opts.quiet) {
      log.error(
        { err, pluginDir },
        `Plugin manifest at ${pluginDir} could not be read or validated: ${reason}`,
      );
    }
    return undefined;
  }
  const legacyFields = resolvedManifest.raw as LegacyPluginFields;
  const name = basename(pluginDir);
  const version =
    resolvedManifest.version && resolvedManifest.version.length > 0
      ? resolvedManifest.version
      : "0.0.0";
  const credentialKeyPatterns = parseCredentialKeyPatterns(
    resolvedManifest.source === LEGACY_PLUGIN_MANIFEST
      ? legacyFields.credentialKeyPatterns
      : undefined,
    pluginDir,
  );
  if (credentialKeyPatterns !== undefined) {
    return { name, version, credentialKeyPatterns };
  }
  return { name, version };
}
