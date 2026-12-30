import assistantPkg from "../package.json" with { type: "json" };

/** The release number. `clients/macos/scripts/release.ts` sets it. */
export const APP_VERSION: string = assistantPkg.version;

// Commit SHA is embedded at compile time via --define in CI.
// Falls back to "unknown" for local development.
function resolveCommitSha(): string {
  const sha = process.env.COMMIT_SHA;
  if (!sha || sha === "unknown") {
    return "unknown";
  }
  return sha;
}

export const COMMIT_SHA: string = resolveCommitSha();
