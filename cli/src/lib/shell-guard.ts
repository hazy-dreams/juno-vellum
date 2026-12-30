/**
 * The assistant's own shell commands run under a guard on macOS
 * (assistant/src/tools/terminal/shell-guard.ts). It blocks stopping the
 * assistant, and one started inside it could not write its own database. It also
 * blocks changing the installed versions, and opening or changing the backups.
 */
export function assertOutsideShellGuard(): void {
  if (process.env.VELLUM_SHELL_GUARD) {
    throw new Error(
      "The assistant's shell can't start, stop, upgrade, back up or restore an assistant. To upgrade, run `assistant upgrade`. For the rest, use a terminal or the assistant's host_bash tool.",
    );
  }
}
