/** One file, named by a path. A bare name would be looked up in PATH instead. */
export const SCRIPT_PATH_PATTERN = /^\/?[\w.-]+(?:\/[\w.-]+)+$/;

// Pieces of an argument the shell passes on exactly as written: no variables,
// substitutions, globs, redirects, or anything that starts a second command.
const PLAIN = String.raw`[\w./:=@,+-]`;
const SINGLE_QUOTED = String.raw`'[^'\r\n]*'`;
const DOUBLE_QUOTED = String.raw`"[^"$\x60\\!\r\n]*"`;
const SCRIPT_CALL = new RegExp(
  `^[ \\t\\n]*(\\S+)(?:[ \\t]+(?:${PLAIN}|${SINGLE_QUOTED}|${DOUBLE_QUOTED})+)*[ \\t\\n]*$`,
);

/**
 * Whether a `bash` call does nothing but run one of `scripts` with literal
 * arguments, in the foreground and without credentials or proxied network.
 */
export function isAllowedScriptCall(
  input: Record<string, unknown>,
  scripts: readonly string[],
): boolean {
  const { command, background, network_mode, credential_ids } = input;
  if (typeof command !== "string") {
    return false;
  }
  const script = SCRIPT_CALL.exec(command)?.[1];
  return (
    script !== undefined &&
    scripts.includes(script) &&
    background !== true &&
    network_mode !== "proxied" &&
    (credential_ids == null ||
      (Array.isArray(credential_ids) && credential_ids.length === 0))
  );
}
